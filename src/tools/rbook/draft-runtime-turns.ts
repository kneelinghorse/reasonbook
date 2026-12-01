// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Orders the private draft runtime's showings, answers and missed hook turns.
// ABOUTME: ID-only showing history lets a missed turn resolve its own showing after a lock clears.
import type { DraftRuntime } from './draft-runtime';
import { EXCERPT_TTL_MS } from './draft-runtime-excerpts';
import { readStoredShowing, type ShownDrafts } from './draft-runtime-shown';
import { DRAFT_EXPIRY_DAYS, DRAFT_EXPIRY_STARTS } from './proposals';

// All hooks and the private runtime are on the same host. The monotonic clock distinguishes
// overlapping calls with the same wall-clock millisecond; the wall time still owns the leases.
export function draftTurnOrder(clock = process.hrtime.bigint()): string {
  return clock.toString().padStart(20, '0');
}
const LEGACY_TURN = '00000000000000000000';
export const SHOWING_ITEM = -1;
export const WINDOW_ITEM = 0;

export interface DraftTurn {
  readonly at: number;
  readonly sequence: string;
}

export type StampedShowing = ShownDrafts & { readonly sequence?: string };

export function hasTurnTable(runtime: DraftRuntime, table: 'turn_order' | 'turn_history'): boolean {
  return Boolean(
    runtime.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
  );
}

export function stampDraftTurn(
  runtime: DraftRuntime,
  session: string,
  item: number,
  at: number,
  sequence: string
): void {
  runtime.db
    .prepare(
      `INSERT INTO turn_order (session, item, at, sequence) VALUES (?, ?, ?, ?)
    ON CONFLICT(session, item) DO UPDATE SET at = excluded.at, sequence = excluded.sequence`
    )
    .run(session, item, at, sequence);
}

export function orderAt(runtime: DraftRuntime, session: string, item: number, at: number) {
  if (!hasTurnTable(runtime, 'turn_order')) return;
  return (
    runtime.db
      .prepare('SELECT sequence FROM turn_order WHERE session = ? AND item = ? AND at = ?')
      .get(session, item, at) as { sequence: string } | undefined
  )?.sequence;
}

export function older(at: number, sequence: string | undefined, turn: DraftTurn): boolean {
  return at < turn.at || (at === turn.at && (sequence ?? LEGACY_TURN) <= turn.sequence);
}

export function assertNoNewerDraftTurn(
  runtime: DraftRuntime,
  session: string,
  at: number,
  sequence: string
): void {
  const later = runtime.db
    .prepare(
      `SELECT 1 FROM (
        SELECT at, sequence FROM turn_history WHERE session = ?
        UNION ALL
        SELECT at, sequence FROM turn_order AS seen WHERE session = ? AND (
          (item = ${SHOWING_ITEM} AND EXISTS (SELECT 1 FROM shown WHERE session = seen.session AND at = seen.at)) OR
          (item = ${WINDOW_ITEM} AND EXISTS (SELECT 1 FROM windows WHERE session = seen.session AND at = seen.at))
        )
      ) WHERE at > ? OR (at = ? AND sequence > ?) LIMIT 1`
    )
    .get(session, session, at, at, sequence);
  if (later)
    throw new Error('A newer draft turn already wrote this conversation’s showing or answer');
}

export function stampedShowing(
  runtime: DraftRuntime,
  session: string,
  at: number
): StampedShowing | null {
  return runtime.db.transaction(() => {
    const showing = readStoredShowing(runtime, session, at);
    return showing && { ...showing, sequence: orderAt(runtime, session, SHOWING_ITEM, showing.at) };
  })();
}

export function recordShowingTurn(
  runtime: DraftRuntime,
  session: string,
  turn: DraftTurn,
  showing: ShownDrafts | null
): void {
  runtime.db
    .prepare(
      `INSERT INTO turn_history (session, at, sequence, showing) VALUES (?, ?, ?, ?)
    ON CONFLICT(session, at, sequence) DO NOTHING`
    )
    .run(session, turn.at, turn.sequence, showing && JSON.stringify(showing));
  runtime.db
    .prepare('DELETE FROM turn_history WHERE session = ? AND at < ?')
    .run(session, turn.at - DRAFT_EXPIRY_DAYS * 86_400_000);
}

/** A runtime from an older install may still hold the showing this upgrade will overwrite. */
export function rememberLegacyShowing(runtime: DraftRuntime, session: string, now: number): void {
  const shown = stampedShowing(runtime, session, now);
  if (shown && !shown.sequence)
    recordShowingTurn(runtime, session, { at: shown.at, sequence: LEGACY_TURN }, shown);
}

/** undefined means history has no witness; null means the earlier turn consumed its showing. */
export function precedingShowing(
  runtime: DraftRuntime,
  session: string,
  turn: DraftTurn
): StampedShowing | null | undefined {
  if (!hasTurnTable(runtime, 'turn_history')) return;
  const row = runtime.db
    .prepare(
      `SELECT at, sequence, showing FROM turn_history
    WHERE session = ? AND (at < ? OR (at = ? AND sequence < ?))
    ORDER BY at DESC, sequence DESC LIMIT 1`
    )
    .get(session, turn.at, turn.at, turn.sequence) as
    | { at: number; sequence: string; showing: string | null }
    | undefined;
  if (!row) return;
  if (row.showing === null || row.at < turn.at - DRAFT_EXPIRY_DAYS * 86_400_000) return null;
  const starts = runtime.db
    .prepare('SELECT COUNT(*) FROM starts WHERE at > ? AND at <= ?')
    .pluck()
    .get(row.at, turn.at) as number;
  if (starts >= DRAFT_EXPIRY_STARTS) return null;
  const showing = JSON.parse(row.showing) as ShownDrafts;
  // The retained witness has the same late-standing and current-only question rules as shown.
  if (row.at <= turn.at - EXCERPT_TTL_MS) {
    if (showing.currentQuestion) return null;
    if (showing.standingSetting) return { ids: showing.ids, at: row.at, sequence: row.sequence };
  }
  return { ...showing, sequence: row.sequence };
}
