// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Stores short-lived operator evidence separately from the direct-record approval window.
// ABOUTME: Late evidence remains conservative across old runtime schemas and old hook writers.
import type Database from 'better-sqlite3';
import type { DraftRuntime } from './draft-runtime';
import { missedAfter, missedAnswer } from './draft-runtime-loss';
import { draftTurnOrder, stampDraftTurn, WINDOW_ITEM } from './draft-runtime-turns';

export const EXCERPT_TTL_MS = 2 * 60 * 60 * 1000;
export const EXCERPT_MAX = 1000;

function hasLate(db: Database.Database): boolean {
  return (db.prepare('PRAGMA table_info(excerpts)').all() as Array<{ name: string }>).some(
    (column) => column.name === 'late'
  );
}

/** Called inside openDraftRuntime's immediate transaction, so concurrent hooks check after locking. */
export function ensureLateColumn(db: Database.Database): void {
  if (hasLate(db)) return;
  try {
    db.exec('ALTER TABLE excerpts ADD COLUMN late INTEGER NOT NULL DEFAULT 0');
  } catch (error) {
    if (!(error instanceof Error) || !/duplicate column name/i.test(error.message) || !hasLate(db))
      throw error;
  }
}

function has(runtime: DraftRuntime, table: string): boolean {
  return Boolean(
    runtime.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
  );
}

/**
 * Decision 1901: the operator's plain yes to the drafts just shown is their approval, so stored
 * words count whatever their class. Only an empty or missing message is no evidence.
 */
function usableWords(message: string): boolean {
  return typeof message === 'string' && message.trim() !== '';
}

/** Store words only. A late answer never grants a direct-record window. */
export function bindExcerpt(
  runtime: DraftRuntime,
  session: string,
  ids: readonly number[],
  message: string,
  reply: string,
  now: number,
  options: {
    readonly late?: boolean;
    readonly windowSize?: number;
    readonly sequence?: string;
  } = {}
): void {
  const keep = runtime.db
    .prepare(`INSERT INTO excerpts (session, draft_id, message, reply, window_size, at, late)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session, draft_id) DO UPDATE SET message = excluded.message,
    reply = excluded.reply, window_size = excluded.window_size, at = excluded.at, late = excluded.late`);
  runtime.db.transaction(() => {
    runtime.db.prepare('DELETE FROM excerpts WHERE at <= ?').run(now - EXCERPT_TTL_MS);
    const sequence = options.sequence ?? draftTurnOrder();
    for (const id of ids) {
      keep.run(
        session,
        id,
        message.slice(0, EXCERPT_MAX),
        reply,
        options.windowSize ?? ids.length,
        now,
        options.late ? 1 : 0
      );
      stampDraftTurn(runtime, session, id, now, sequence);
    }
  })();
}

/**
 * Bind the operator's message to the drafts it answers: their words (cut to 1,000 characters),
 * its class and the window's size per draft, and the window itself, open until the turn ends.
 * Older words of every session are pruned here.
 */
export function bindWindow(
  runtime: DraftRuntime,
  session: string,
  ids: readonly number[],
  message: string,
  reply: string,
  now: number,
  /** s97-m12: drafts shown before the latest reply: the words bind them only as 'other'. */
  earlier: readonly number[] = [],
  sequence = draftTurnOrder()
): void {
  runtime.db.transaction(() => {
    bindExcerpt(runtime, session, ids, message, reply, now, { sequence });
    bindExcerpt(runtime, session, earlier, message, 'other', now, {
      windowSize: ids.length + earlier.length,
      sequence,
    });
    runtime.db
      .prepare(
        `INSERT INTO windows (session, draft_ids, open, at) VALUES (?, ?, 1, ?)
         ON CONFLICT(session) DO UPDATE SET draft_ids = excluded.draft_ids, open = 1, at = excluded.at`
      )
      .run(session, JSON.stringify(ids), now);
    stampDraftTurn(runtime, session, WINDOW_ITEM, now, sequence);
  })();
}

/** Retire any direct-record window. An empty closed row remembers only hook presence. */
export function closeWindow(
  runtime: DraftRuntime,
  session: string,
  now = Date.now(),
  sequence = draftTurnOrder()
): void {
  runtime.db
    .prepare(
      `INSERT INTO windows (session, draft_ids, open, at) VALUES (?, '[]', 0, ?)
     ON CONFLICT(session) DO UPDATE SET draft_ids = '[]', open = 0, at = excluded.at`
    )
    .run(session, now);
  stampDraftTurn(runtime, session, WINDOW_ITEM, now, sequence);
}

/** The drafts the session's latest message was bound to, while its turn runs and within the TTL. */
export function openWindow(runtime: DraftRuntime, session: string, now: number): number[] {
  const missed = missedAfter(runtime, session, WINDOW_ITEM);
  return runtime.db.transaction(() => {
    if (!has(runtime, 'windows')) return [];
    const row = runtime.db
      .prepare('SELECT draft_ids, open, at FROM windows WHERE session = ?')
      .get(session) as { draft_ids: string; open: number; at: number } | undefined;
    if (!row || row.open !== 1 || row.at <= now - EXCERPT_TTL_MS || missed(row.at)) return [];
    let ids: unknown;
    try {
      ids = JSON.parse(row.draft_ids);
    } catch {
      return [];
    }
    if (!Array.isArray(ids) || !has(runtime, 'excerpts')) return [];
    // A window written by an older hook is usable only with its own surviving words.
    const evidence = runtime.db
      .prepare('SELECT draft_id, message FROM excerpts WHERE session = ? AND at = ?')
      .all(session, row.at) as Array<{ draft_id: number; message: string }>;
    const answered = new Set(
      evidence.filter((item) => usableWords(item.message)).map((item) => item.draft_id)
    );
    return ids.filter((id): id is number => Number.isInteger(id) && answered.has(id));
  })();
}

export interface StoredExcerpt {
  readonly message: string;
  readonly reply: string;
  /** Set only by a writer that checked a single, timely, current standing proposal. */
  readonly standingSetting?: true;
  readonly windowSize: number;
  readonly at: number;
  readonly late: boolean;
}

/** Preserve an absent or invalid late flag until the decision reader checks timeliness. */
export function readRawExcerpt(runtime: DraftRuntime, session: string, draftId: number) {
  if (!has(runtime, 'excerpts')) return null;
  const flag = hasLate(runtime.db) ? "CASE WHEN typeof(late) = 'integer' THEN late END" : 'NULL';
  return runtime.db
    .prepare(
      `SELECT message, reply, window_size AS windowSize, at, ${flag} AS late FROM excerpts WHERE session = ? AND draft_id = ?`
    )
    .get(session, draftId) as (Omit<StoredExcerpt, 'late'> & { late: number | null }) | undefined;
}

/** The operator's words for a draft in a session, if younger than the TTL. */
export function readExcerpt(
  runtime: DraftRuntime,
  session: string,
  draftId: number,
  now: number
): StoredExcerpt | null {
  const missed = missedAnswer(runtime, session, draftId);
  return runtime.db.transaction((): StoredExcerpt | null => {
    const row = readRawExcerpt(runtime, session, draftId);
    if (!row || row.at <= now - EXCERPT_TTL_MS || !usableWords(row.message)) return null;
    if (row.reply !== 'decline' && missed(row.at)) return null;
    if (row.reply === 'standing-setting')
      return row.at <= now
        ? { ...row, reply: 'approval', late: row.late === 1, standingSetting: true }
        : null;
    return { ...row, late: row.late === 1 };
  })();
}
