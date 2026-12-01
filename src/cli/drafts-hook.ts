// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s93-m06 — what the hooks do with drafts: Stop stores "Would record" lines silently and notes what the reply
// ABOUTME: showed; the next message binds only to that; session start counts toward expiry; session end forgets.

import {
  openStore,
  storeTimeout,
  checkDeadline,
  withRuntime,
  unexpired,
} from './drafts-hook-runtime';
export {
  prepareOffer,
  NO_OFFER,
  OFFERS_PER_START,
  OFFER_TEXT_MAX,
  type PreparedOffer,
} from './drafts-offer';

import {
  keywordOverlap,
  proseLines,
  readDraftReply,
  SINGLE_REVISION_FLOOR,
  type DraftLine,
} from '../tools/rbook/draft-grammar';
import {
  clearCurrentQuestion,
  closeWindow,
  dropKept,
  endDraftSession,
  openDraftRuntime,
  openWindow,
  carryShown,
  pruneAllRuntimes,
  pendingDeclines,
  readExcerpt,
  recordSessionStart,
  setShown,
  type DraftRuntime,
} from '../tools/rbook/draft-runtime';
import {
  draftTurnOrder,
  noteMissedDraftTurn,
  observeDraftShowing,
} from '../tools/rbook/draft-runtime-loss';
import { assertNoNewerDraftTurn, rememberLegacyShowing } from '../tools/rbook/draft-runtime-turns';
import {
  uniqueStandingSetting,
  visibleQuestion,
  visibleStandingSetting,
} from '../tools/rbook/draft-question';
import { replaceUnkept } from '../tools/rbook/draft-runtime-unkept';
import { readSettles } from '../tools/rbook/draft-settle-grammar';
import { applySettles, NOTE_REASONS, unkeptEntries } from './drafts-settle';
import { harnessSessionHash } from '../tools/rbook/harness-session';
import {
  ensureProposalsTable,
  getDraft,
  insertDraft,
  markReplaced,
  markRevisedAfterApproval,
  newestPending,
  pendingDrafts,
  proposalsTableExists,
  rawRunner,
  type DraftRow,
} from '../tools/rbook/proposals';
import { isReadOnlyAgentSession } from '../tools/rbook/read-only-agent-guard';
import { lastAssistantText } from './transcript-scan';
import { readScans } from '../tools/rbook/draft-runtime';
import { scanSession, sessionOutside } from './drafts-scan';
export { sessionOutside } from './drafts-scan';
import { retryRetainedDeclines } from './drafts-decline';
import { revisions } from './drafts-revisions';

/** Stop keeps this much of its budget for closing up after the scan. */
const SCAN_MARGIN_MS = 60;

function same(a: string, b: string): boolean {
  const norm = (text: string): string =>
    text
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(/[.!…\s]+$/, '')
      .trim();
  return norm(a) === norm(b);
}

/**
 * Counted when a non-compact session starts; nothing is written to the store. Also prunes every
 * store's stale words. Best effort, never throws: an uncounted start only lets a draft live to its
 * 7-day limit, and the digest and the session link matter more at session start.
 */
export function onSessionStart(
  dbPath: string,
  rawSessionId: string,
  source: string | undefined,
  env: NodeJS.ProcessEnv,
  now: number = Date.now()
): boolean {
  // A review-role session writes nothing, and a critic's run must not shorten anyone's lease.
  if (isReadOnlyAgentSession(env)) return true;
  try {
    pruneAllRuntimes(env, now);
    if (source === 'compact') return true;
    // Only a start after a draft exists counts toward its expiry, and a session that started
    // before every pending draft is concurrent with them: with none pending, nothing is written
    // (the session-start hook stays a read; tests/tools/rbook/reads-never-write.test.ts).
    if (!hasPending(dbPath)) return true;
    return withRuntime(dbPath, env, false, (runtime) => {
      recordSessionStart(runtime, harnessSessionHash(rawSessionId), now);
      return true;
    });
  } catch {
    return false;
  }
}

function hasPending(dbPath: string): boolean {
  const db = openStore(dbPath, true);
  try {
    return pendingDrafts(rawRunner(db)).length > 0;
  } finally {
    db.close();
  }
}

/** Best effort, never throws: words left behind expire within two hours, and the close matters more. */
export function onSessionEnd(
  dbPath: string,
  rawSessionId: string,
  env: NodeJS.ProcessEnv
): boolean {
  try {
    return withRuntime(dbPath, env, false, (runtime) => {
      endDraftSession(runtime, harnessSessionHash(rawSessionId));
      return true;
    });
  } catch {
    return false;
  }
}

export interface StopOutcome {
  readonly lines: number;
  readonly created: number;
  readonly replaced: number;
  readonly elsewhere: number;
  readonly dropped: number;
}

/**
 * The pending drafts explicitly named as `draft P12` or `proposal P12`, in first-mention order.
 * on a prose line (outside code, links and URLs) that also shares the draft's subject at the
 * single-revision floor (the build critic, B1): "Now the P1 fix itself" names no draft.
 */
export function namedDrafts(reply: string, pending: readonly DraftRow[]): number[] {
  const byId = new Map(pending.map((draft) => [draft.id, draft]));
  const ids: number[] = [];
  for (const line of proseLines(reply)) {
    for (const match of line.matchAll(
      /\b(?:draft|proposal)\s+P([1-9]\d{0,15})(?![\w/\\-]|\.\w)/gi
    )) {
      const draft = byId.get(Number(match[1]));
      if (
        draft &&
        !ids.includes(draft.id) &&
        keywordOverlap(line, draft.text) >= SINGLE_REVISION_FLOOR
      )
        ids.push(draft.id);
    }
  }
  return ids;
}

function setOutside(dbPath: string, ids: readonly number[], outside: number | null): void {
  const db = openStore(dbPath, false);
  try {
    rawRunner(db).run(
      `UPDATE proposals SET outside_content = ? WHERE id IN (${ids.map(() => '?').join(', ')})`,
      [outside, ...ids]
    );
  } finally {
    db.close();
  }
}

export function onStop(options: {
  readonly dbPath: string;
  readonly rawSessionId: string;
  readonly reply?: string;
  readonly transcriptPath?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly deadlineAtMs: number;
  readonly now?: number;
  readonly turnClock?: bigint;
}): StopOutcome {
  const none = { lines: 0, created: 0, replaced: 0, elsewhere: 0, dropped: 0 };
  if (isReadOnlyAgentSession(options.env)) return none;
  const now = options.now ?? Date.now();
  const sequence = draftTurnOrder(options.turnClock);
  const session = harnessSessionHash(options.rawSessionId);
  let runtime: DraftRuntime | null = null;
  let showing: ReturnType<typeof observeDraftShowing> | undefined;
  let showingWritten = false;
  try {
    runtime = openDraftRuntime(options.dbPath, options.env, { timeoutMs: storeTimeout() });
    showing = observeDraftShowing(options.dbPath, options.env, session, now, runtime);
    const windowIds = runtime
      ? runtime.db
          .transaction((active: DraftRuntime) => {
            assertNoNewerDraftTurn(active, session, now, sequence);
            rememberLegacyShowing(active, session, now);
            // Retire the previous question before any fallible project read.
            clearCurrentQuestion(active, session);
            const ids = openWindow(active, session, now);
            closeWindow(active, session, now, sequence);
            return ids;
          })
          .immediate(runtime)
      : [];
    if (runtime) retryRetainedDeclines(options.dbPath, runtime);
    else {
      showingWritten = true;
      noteMissedDraftTurn(options.dbPath, options.env, session, now, 'stop', sequence, showing);
    }
    const declined = new Set(runtime ? pendingDeclines(runtime).map((entry) => entry.id) : []);
    const fromReply = options.reply !== undefined;
    const reply =
      options.reply ??
      (options.transcriptPath ? lastAssistantText(options.transcriptPath) : null) ??
      '';
    const read = readDraftReply(reply);
    const settles = readSettles(reply, read);
    const sameReply = new Set<number>();
    const mentionsId = /\bP[1-9]\d{0,15}\b/.test(reply);
    const question = visibleQuestion(options.reply);
    const priorOutside = runtime ? sessionOutside(readScans(runtime, session)) : null;
    const shown: number[] = [];
    const createdIds: number[] = [];
    const standing = visibleStandingSetting(options.reply, read);
    let standingId: number | undefined;
    let replaced = 0;
    if (read.lines.length || mentionsId || question) {
      checkDeadline(options.deadlineAtMs);
      const db = openStore(options.dbPath, false);
      try {
        const run = rawRunner(db);
        const update = (): void => {
          if (read.lines.length) ensureProposalsTable(run);
          else if (!proposalsTableExists(run)) return;
          const live = unexpired(runtime, pendingDrafts(run), now).filter(
            (row) => !declined.has(row.id)
          );
          if (question) {
            const matches = live.filter(
              (row) => row.kind === question.kind && row.text === question.statement
            );
            if (matches.length === 1 && matches[0].replacedBy === null) shown.push(matches[0].id);
            return;
          }
          const window = live.filter((row) => windowIds.includes(row.id));
          const fresh: DraftLine[] = [];
          for (const line of read.lines) {
            const unique = standing === line ? uniqueStandingSetting(line, live) : undefined;
            const repeated =
              unique ?? live.find((row) => row.kind === line.kind && same(row.text, line.text));
            if (repeated) {
              if (unique) standingId = unique.id;
              if (!shown.includes(repeated.id)) shown.push(repeated.id);
              sameReply.add(repeated.id);
            } else fresh.push(line);
          }
          // s97-m12 (learning #481): a line revises a draft the operator's last message answered at
          // the window's floors, and any other pending draft of this session at the coverage rule,
          // so a revision never leaves what it revises pending. A draft the operator plainly
          // approved keeps that approval: its revision is linked, and it stays pending, to be
          // recorded only in its own words. Window drafts are matched first.
          const approved = (row: DraftRow): boolean => {
            const excerpt = runtime && readExcerpt(runtime, session, row.id, now);
            return excerpt?.reply === 'approval' && !excerpt.late;
          };
          const candidates = [
            ...window,
            ...live.filter((row) => row.sourceSession === session && !windowIds.includes(row.id)),
          ].filter((row) => !shown.includes(row.id));
          const revised = revisions(
            fresh,
            candidates,
            (row) => windowIds.includes(row.id) && !approved(row)
          );
          const at = new Date(now).toISOString();
          fresh.forEach((line, position) => {
            const id = insertDraft(run, {
              text: line.text,
              kind: line.kind,
              sourceSession: session,
              assistantExcerpt: read.excerpt || null,
              evidence: line.evidence,
              outsideContent: priorOutside,
              createdAt: at,
            });
            if (standing === line) standingId = id;
            createdIds.push(id);
            shown.push(id);
            const old = revised.get(position);
            // s100-m02 (verification round 2): the line joins an approved draft's chain at its
            // newest pending draft, and one there the operator never approved it retires, as it
            // would any unapproved draft it revised.
            const target = old && approved(old) ? getDraft(run, newestPending(run, old.id)) : null;
            for (const touched of [id, old?.id, target?.id]) if (touched) sameReply.add(touched);
            if (target && target.id !== old!.id && !approved(target))
              replaced += markReplaced(run, target.id, id, at);
            else if (old && approved(old)) markRevisedAfterApproval(run, old.id, id);
            else if (old) replaced += markReplaced(run, old.id, id, at);
          });
          for (const id of namedDrafts(
            reply,
            unexpired(runtime, pendingDrafts(run), now).filter((row) => !declined.has(row.id))
          ))
            if (!shown.includes(id)) shown.push(id);
        };
        // s96-m11: take the write lock before reading pending drafts for insertion.
        if (read.lines.length) db.transaction(update).immediate();
        else db.transaction(update)();
      } finally {
        db.close();
      }
    }
    // A Settled line takes its draft out of the showing even if settlement fails (s109-m02).
    const named = new Set(settles.named);
    if (runtime) {
      const activeRuntime = runtime;
      activeRuntime.db
        .transaction(() => {
          assertNoNewerDraftTurn(activeRuntime, session, now, sequence);
          carryShown(activeRuntime, session, now);
          const visible = shown.filter((id) => !named.has(id));
          const currentQuestion = Boolean(question && visible.length === 1);
          // A fresh ordinary question also retires an earlier carried copy.
          dropKept(
            activeRuntime,
            session,
            currentQuestion ? [...settles.named, ...visible] : settles.named
          );
          setShown(
            activeRuntime,
            session,
            visible,
            now,
            currentQuestion,
            visible.length === 1 && visible[0] === standingId,
            sequence
          );
        })
        .immediate();
      showingWritten = true;
    }
    const outcomes = fromReply
      ? applySettles({
          dbPath: options.dbPath,
          runtime,
          session,
          lines: settles.settles,
          sameReply,
          now,
          deadlineAtMs: options.deadlineAtMs,
        })
      : [];
    const unkept = unkeptEntries(read, settles, outcomes, fromReply);
    if (runtime) {
      replaceUnkept(runtime, session, unkept, now);
      if (options.transcriptPath) {
        const outside = scanSession(
          runtime,
          session,
          options.transcriptPath,
          options.deadlineAtMs - SCAN_MARGIN_MS
        );
        if (createdIds.length && outside !== priorOutside)
          setOutside(options.dbPath, createdIds, outside);
      }
    }
    return {
      lines: read.lines.length,
      created: createdIds.length,
      replaced,
      elsewhere: read.elsewhere,
      dropped: unkept.filter((entry) => !NOTE_REASONS.has(entry.reason)).length,
    };
  } catch (error) {
    if (!showingWritten)
      noteMissedDraftTurn(options.dbPath, options.env, session, now, 'stop', sequence, showing);
    throw error;
  } finally {
    runtime?.close();
  }
}
