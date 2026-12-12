// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks decision evidence in one read-only snapshot of the private draft runtime.
// ABOUTME: Timely plain approvals survive a turn boundary. Other words need the prompt that bound them.

import {
  pendingDeclines,
  startsSince,
  type DraftRuntime,
  type StoredExcerpt,
} from './draft-runtime';
import { EXCERPT_MAX, EXCERPT_TTL_MS, readRawExcerpt } from './draft-runtime-excerpts';
import { classifyReply } from './draft-grammar';
import { getDraft, type DraftRow, type SqlRunner } from './proposals';
import { missedAfter, missedAnswer } from './draft-runtime-loss';
import { hasTurnTable, orderAt, WINDOW_ITEM, type DraftTurn } from './draft-runtime-turns';

export interface DecisionAnswer extends StoredExcerpt {
  readonly session: string;
  readonly storeKey: string;
  readonly sequence?: string;
  readonly members?: readonly number[];
}

/** Even when the excerpt may be cut short, refuse a link if the words we would
 * quote read as a question or decline about the drafts that received them. */
export function contradictsAnswer(
  answer: DecisionAnswer,
  draft: DraftRow,
  run: SqlRunner
): boolean {
  if (!answer.members) return false;
  const bound: DraftRow[] = [];
  for (const member of answer.members) {
    const row = member === draft.id ? draft : getDraft(run, member);
    if (!row) return true;
    bound.push(row);
  }
  const words = classifyReply(answer.message, bound);
  return words === 'decline' || words === 'question';
}

function promptWindow(
  runtime: DraftRuntime,
  session: string,
  id: number,
  answer: DecisionAnswer
): number[] | null {
  const { at, sequence, late, windowSize } = answer;
  if (
    typeof sequence !== 'string' ||
    !/^\d{20}$/.test(sequence) ||
    sequence === '00000000000000000000' ||
    orderAt(runtime, session, WINDOW_ITEM, at) !== sequence ||
    !hasTurnTable(runtime, 'turn_history')
  )
    return null;

  // A replayed missed Stop can leave a late answer's empty window and both stamps intact.
  const latest = runtime.db
    .prepare(
      'SELECT at, sequence, showing FROM turn_history WHERE session = ? ORDER BY at DESC, sequence DESC LIMIT 1'
    )
    .get(session) as (DraftTurn & { showing: string | null }) | undefined;
  if (latest?.at !== at || latest.sequence !== sequence || latest.showing !== null) return null;
  if (
    !runtime.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='windows'").get()
  )
    return null;
  // A current prompt consumed its showing. A legacy Stop may only leave a shown row,
  // and an older prompt that consumes it can overwrite a sibling without updating history.
  if (runtime.db.prepare('SELECT 1 FROM shown WHERE session = ?').get(session)) return null;
  const siblings = runtime.db
    .prepare(
      `SELECT e.draft_id AS id, e.at, t.sequence,
         (e.message IS ? AND e.reply IS ? AND e.late IS ? AND e.window_size IS ?) AS agrees
       FROM excerpts e LEFT JOIN turn_order t
         ON t.session=e.session AND t.item=e.draft_id AND t.at=e.at
       WHERE e.session=? AND e.at>=? ORDER BY e.draft_id`
    )
    .all(answer.message, answer.reply, Number(late), windowSize, session, at) as Array<{
    id: number;
    at: number;
    sequence: string | null;
    agrees: number;
  }>;
  const members = new Set<number>();
  for (const sibling of siblings) {
    if (sibling.at !== at || !sibling.sequence || sibling.sequence > sequence) return null;
    if (sibling.sequence !== sequence) continue; // A different, earlier turn in the same millisecond.
    if (!sibling.agrees || !Number.isSafeInteger(sibling.id) || sibling.id < 1) return null;
    members.add(sibling.id);
  }
  if (members.size !== windowSize || !members.has(id)) return null;
  const row = runtime.db
    .prepare('SELECT draft_ids, open FROM windows WHERE session = ? AND at = ?')
    .get(session, at) as { draft_ids: string; open: number } | undefined;
  if (!row || row.open !== (late ? 0 : 1) || typeof row.draft_ids !== 'string') return null;
  let ids: unknown;
  try {
    ids = JSON.parse(row.draft_ids);
  } catch {
    return null;
  }
  if (!Array.isArray(ids)) return null;
  if (late) return ids.length === 0 ? [...members] : null;
  return ids.length === windowSize &&
    new Set(ids).size === windowSize &&
    ids.every((item) => members.has(item))
    ? ids
    : null;
}

export function decisionEvidence(
  runtime: DraftRuntime,
  session: string,
  id: number,
  createdAtMs: number,
  now: number
) {
  // Sample the independent loss files before SQLite pins its snapshot. A concurrent
  // replay commits the history before removing the marker, so at least one is visible.
  const missed = missedAnswer(runtime, session, id);
  const ended = missedAfter(runtime, session, WINDOW_ITEM);
  return runtime.db.transaction(() => {
    const declines = pendingDeclines(runtime);
    const declined = declines.some((entry) => entry.id === id);
    const starts = startsSince(runtime, createdAtMs);
    const state = { declines, declined, starts };
    const row = readRawExcerpt(runtime, session, id);
    if (declined || !row || row.at <= now - EXCERPT_TTL_MS) return { ...state, answer: null };
    const answer: DecisionAnswer = {
      ...row,
      late: row.late === 1,
      session,
      storeKey: runtime.storeKey,
      sequence: orderAt(runtime, session, id, row.at),
    };
    if (row.reply === 'decline') return { ...state, answer };
    if (
      !Number.isSafeInteger(row.at) ||
      row.at > now ||
      row.at < createdAtMs ||
      !Number.isSafeInteger(row.windowSize) ||
      row.windowSize < 1 ||
      typeof row.message !== 'string' ||
      !row.message.trim() ||
      row.message.length > EXCERPT_MAX ||
      (row.late !== 0 && row.late !== 1) ||
      missed(row.at)
    )
      return { ...state, answer: 'stale' as const };
    if (row.reply === 'question' || (row.reply === 'approval' && row.late === 0))
      return { ...state, answer };
    // Current hooks write a late yes as "other". A standing-setting row, unknown
    // class or an approval over a leftover late bit cannot attest a decision.
    const members =
      row.reply === 'other' && !ended(row.at) ? promptWindow(runtime, session, id, answer) : null;
    return { ...state, answer: members ? { ...answer, members } : ('stale' as const) };
  })();
}
