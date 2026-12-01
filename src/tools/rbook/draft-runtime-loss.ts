// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Remembers a missed prompt or showing even when its SQLite runtime cannot be written.
// ABOUTME: Read-only approval checks honor the loss until a runtime writer can replay it.
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DRAFT_TURN_SCHEMA,
  draftRuntimeDir,
  openDraftRuntime,
  startsSince,
  type DraftRuntime,
} from './draft-runtime';
import { draftProjectIdentity } from './draft-runtime-authority';
import { forgetShownAnswers } from './draft-runtime-shown';
import {
  hasTurnTable,
  older,
  orderAt,
  precedingShowing,
  recordShowingTurn,
  rememberLegacyShowing,
  SHOWING_ITEM,
  stampedShowing,
  WINDOW_ITEM,
  type DraftTurn,
  type StampedShowing,
} from './draft-runtime-turns';
import { safeDestination } from './local-telemetry';
import { getDraft, isExpired, rawRunner } from './proposals';
import { draftStoreKey, plainSqliteFile } from './store-key';
import { storedTimeMs } from './stored-time';

export { draftTurnOrder } from './draft-runtime-turns';

type TurnKind = 'prompt' | 'decline' | 'stop';
interface Observation {
  readonly storeKey?: string;
  readonly identity?: string;
  readonly showing?: StampedShowing | null;
}
interface MissedTurn extends DraftTurn, Observation {
  readonly session: string;
  readonly kind: TurnKind;
}

function hasDirectory(dir: string): boolean {
  try {
    if (fs.lstatSync(dir).isDirectory()) return true;
    throw new Error('Unsafe missed draft directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Observe the showing before the fallible project operation may let a newer turn replace it. */
export function observeDraftShowing(
  dbPath: string,
  env: NodeJS.ProcessEnv,
  session: string,
  at: number,
  runtime?: DraftRuntime | null
): Observation {
  let identity: string | undefined;
  let source = runtime ?? null;
  let reader: DraftRuntime | null = null;
  try {
    identity = draftProjectIdentity(dbPath);
    source ??= reader =
      openDraftRuntime(dbPath, env, { readonly: true, timeoutMs: 0 }) ??
      openDraftRuntime(dbPath, env, { readonly: true, knownAuthorityOnly: true, timeoutMs: 0 });
    return {
      identity,
      storeKey: source?.storeKey,
      showing: source ? stampedShowing(source, session, at) : undefined,
    };
  } catch {
    // An exclusive lock can prevent even a read. The earlier authority can be resolved after unlock.
    return { identity, storeKey: source?.storeKey };
  } finally {
    reader?.close();
  }
}

// Discover the marker by path even when SQLite cannot provide the key. The payload's project key
// has the private runtime's authority lifetime, including an atomic same-project file replacement.
export function draftLossDirectory(dbPath: string, env: NodeJS.ProcessEnv): string {
  return path.join(draftRuntimeDir(env), 'lost', draftStoreKey({ dbPath, projectId: 'lost' }));
}

/** Persist ID-only recovery even when one of the two stores is unwritable. */
export function noteMissedDraftTurn(
  dbPath: string,
  env: NodeJS.ProcessEnv,
  session: string,
  at: number,
  kind: TurnKind,
  sequence: string,
  observation?: Observation
): void {
  const turn = {
    session,
    at,
    kind,
    sequence,
    ...(observation ?? observeDraftShowing(dbPath, env, session, at)),
  };
  try {
    publishMissedDraftTurn(dbPath, env, turn);
  } catch (publicationError) {
    let writer: DraftRuntime | null = null;
    try {
      writer =
        openDraftRuntime(dbPath, env, {
          existingOnly: true,
          knownAuthorityOnly: true,
          timeoutMs: 0,
        }) ?? openDraftRuntime(dbPath, env, { existingOnly: true, timeoutMs: 0 });
      if (!writer) throw new Error('The private draft runtime is unavailable');
      const runtime = writer;
      if (!belongsToRuntime(turn, runtime)) throw new Error('The private draft runtime changed');
      runtime.db.transaction(() => recoverMissedDraftTurn(runtime, turn)).immediate();
    } catch (recoveryError) {
      throw new Error(
        'Could not preserve the missed draft turn. Earlier draft evidence may remain. ' +
          `Fallback write failed (${String(publicationError)}). Runtime recovery failed (${String(recoveryError)}).`
      );
    } finally {
      writer?.close();
    }
  }
}

function recoverMissedDraftTurn(runtime: DraftRuntime, turn: MissedTurn): void {
  runtime.db.exec(DRAFT_TURN_SCHEMA);
  rememberLegacyShowing(runtime, turn.session, turn.at);
  let markers;
  try {
    markers = missedDraftTurns(runtime);
  } catch {
    // SQLite can revoke older words even if the filesystem cannot establish decline authority.
  }
  const turns = affectedTurns(runtime, [
    ...(markers ?? []),
    ...deferredDeclineTurns(runtime),
    turn,
  ]);
  const resolved = turns.find(
    ({ session, at, sequence }) =>
      session === turn.session && at === turn.at && sequence === turn.sequence
  );
  if (!resolved) throw new Error('Could not resolve the missed draft turn');
  const needsValidation = resolved.kind === 'decline' && resolved.ids.length > 0;
  if (markers || !needsValidation) {
    try {
      applyMissedDraftTurns(runtime, [resolved]);
      return;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (!needsValidation || (code !== 'SQLITE_BUSY' && code !== 'SQLITE_LOCKED')) throw error;
    }
  }
  // Retire the showing now. Replay can validate the ID-only decline with complete evidence.
  runtime.db
    .prepare(
      'INSERT OR IGNORE INTO deferred_decline_turns (at, sequence, payload) VALUES (?, ?, ?)'
    )
    .run(turn.at, turn.sequence, JSON.stringify({ ...turn, showing: resolved.showing }));
  applyMissedDraftTurns(runtime, [{ ...resolved, kind: 'prompt' }]);
}

function publishMissedDraftTurn(dbPath: string, env: NodeJS.ProcessEnv, turn: MissedTurn): void {
  if (!hasDirectory(draftRuntimeDir(env))) return;
  const directory = draftLossDirectory(dbPath, env);
  const target = { dbPath, projectId: '' };
  if (!safeDestination(directory, target))
    throw new Error('Cannot safely retain a missed draft turn');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!safeDestination(directory, target) || !fs.lstatSync(directory).isDirectory())
    throw new Error('Cannot safely retain a missed draft turn');
  const name = randomUUID();
  const temporary = path.join(directory, name);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(turn));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, path.join(directory, `${name}.json`));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function belongsToRuntime(turn: MissedTurn, runtime: DraftRuntime): boolean {
  if (turn.storeKey !== undefined) {
    if (!/^[a-f0-9]{32}$/.test(turn.storeKey)) throw new Error('Invalid missed draft store key');
    return turn.storeKey === runtime.storeKey;
  }
  if (!turn.identity || turn.identity !== draftProjectIdentity(runtime.storePath))
    throw new Error('The project was replaced before its missed draft turn could be identified');
  return true;
}

function missedDraftTurns(runtime: DraftRuntime): Array<MissedTurn & { file: string }> {
  if (!hasDirectory(runtime.lossDirectory)) return [];
  if (!safeDestination(runtime.lossDirectory, { dbPath: runtime.storePath, projectId: '' }))
    throw new Error('Cannot safely read missed draft turns');
  const turns: Array<MissedTurn & { file: string }> = [];
  for (const name of fs.readdirSync(runtime.lossDirectory)) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
    const file = path.join(runtime.lossDirectory, name);
    if (!plainSqliteFile(file)) throw new Error('Unsafe missed draft turn');
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      // A writer finished replaying this exact marker while we listed the directory.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const turn = JSON.parse(raw) as MissedTurn;
    if (
      !/^[a-f0-9]{16}$/.test(turn.session) ||
      !Number.isSafeInteger(turn.at) ||
      !/^\d{20}$/.test(turn.sequence) ||
      !['prompt', 'decline', 'stop'].includes(turn.kind)
    )
      throw new Error('Invalid missed draft turn');
    if (belongsToRuntime(turn, runtime)) turns.push({ ...turn, file });
  }
  return turns;
}

function affectedTurns(runtime: DraftRuntime, turns: MissedTurn[]) {
  const consumed = new Map<string, MissedTurn>();
  return turns
    .sort((a, b) => a.at - b.at || a.sequence.localeCompare(b.sequence))
    .map((turn) => {
      const historical = precedingShowing(runtime, turn.session, turn);
      const observed =
        turn.showing === undefined ||
        (turn.showing && !older(turn.showing.at, turn.showing.sequence, turn))
          ? stampedShowing(runtime, turn.session, turn.at)
          : turn.showing;
      const showing = historical === undefined ? observed : historical;
      const earlier = consumed.get(turn.session);
      const ids =
        showing &&
        older(showing.at, showing.sequence, turn) &&
        (!earlier || !older(showing.at, showing.sequence, earlier))
          ? showing.ids
          : [];
      consumed.set(turn.session, turn);
      return { ...turn, showing, ids };
    });
}

export function missedAfter(runtime: DraftRuntime, session: string, item: number) {
  const turns = missedDraftTurns(runtime).filter((turn) => turn.session === session);
  return (at: number) =>
    turns.some((turn) => at <= turn.at && older(at, orderAt(runtime, session, item, at), turn));
}

export function missedAnswer(runtime: DraftRuntime, session: string, id: number) {
  const turns = missedDraftTurns(runtime).filter((turn) => turn.session === session);
  return (at: number) =>
    affectedTurns(runtime, turns).some(
      (turn) =>
        turn.ids.includes(id) && turn.at >= at && older(at, orderAt(runtime, session, id, at), turn)
    );
}

function lostDeclines(runtime: DraftRuntime, turns: ReturnType<typeof affectedTurns>) {
  const declines = turns.filter((turn) => turn.kind === 'decline' && turn.ids.length);
  if (!declines.length) return [];
  const project = new Database(runtime.storePath, {
    readonly: true,
    fileMustExist: true,
    timeout: 0,
  });
  try {
    const run = rawRunner(project);
    return project.transaction(() =>
      declines.flatMap((turn) =>
        turn.ids.flatMap((id) => {
          const draft = getDraft(run, id);
          if (!draft || draft.outcome !== 'pending') return [];
          const createdAt = storedTimeMs(draft.createdAt);
          if (
            !Number.isFinite(createdAt) ||
            createdAt > (turn.showing?.at ?? turn.at) ||
            isExpired(draft, startsSince(runtime, createdAt, turn.at), turn.at)
          )
            return [];
          return [{ id, at: turn.at }];
        })
      )
    )();
  } finally {
    project.close();
  }
}

/** Retain a decline until the store settles it; never keep its words or renew its first time. */
export function retainDeclines(runtime: DraftRuntime, ids: readonly number[], at: number): void {
  const retain = runtime.db.prepare(`INSERT INTO pending_declines (draft_id, at) VALUES (?, ?)
    ON CONFLICT(draft_id) DO NOTHING`);
  runtime.db.transaction(() => {
    for (const id of ids) retain.run(id, at);
  })();
}

/** Call only once the store durably declined the draft or authoritatively ended its pending state. */
export function clearPendingDeclines(runtime: DraftRuntime, ids: readonly number[]): void {
  const clear = runtime.db.prepare('DELETE FROM pending_declines WHERE draft_id = ?');
  runtime.db.transaction(() => {
    for (const id of ids) clear.run(id);
  })();
}

function deferredDeclineTurns(runtime: DraftRuntime): MissedTurn[] {
  if (
    !runtime.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deferred_decline_turns'"
      )
      .get()
  )
    return [];
  const rows = runtime.db
    .prepare('SELECT payload FROM deferred_decline_turns')
    .pluck()
    .all() as string[];
  return rows.map((row) => JSON.parse(row) as MissedTurn);
}

export function missedDeclines(runtime: DraftRuntime) {
  const turns = missedDraftTurns(runtime);
  return () =>
    lostDeclines(runtime, affectedTurns(runtime, [...turns, ...deferredDeclineTurns(runtime)]));
}

/** Commit to SQLite before removing the uniquely named markers. Replaying is idempotent. */
export function replayMissedDraftTurns(runtime: DraftRuntime): void {
  if (!missedDraftTurns(runtime).length && !deferredDeclineTurns(runtime).length) return;
  const replayed = runtime.db
    .transaction(() => {
      const turns = missedDraftTurns(runtime);
      const deferred = deferredDeclineTurns(runtime);
      applyMissedDraftTurns(runtime, affectedTurns(runtime, [...turns, ...deferred]));
      if (deferred.length) runtime.db.prepare('DELETE FROM deferred_decline_turns').run();
      return turns.map((turn) => turn.file);
    })
    .immediate();
  for (const file of replayed) fs.rmSync(file, { force: true });
}

function applyMissedDraftTurns(
  runtime: DraftRuntime,
  turns: ReturnType<typeof affectedTurns>
): void {
  for (const { id, at } of lostDeclines(runtime, turns)) retainDeclines(runtime, [id], at);
  for (const turn of turns) {
    const ids = turn.ids.filter((id) => {
      const at = runtime.db
        .prepare('SELECT at FROM excerpts WHERE session = ? AND draft_id = ?')
        .pluck()
        .get(turn.session, id) as number | undefined;
      return at !== undefined && older(at, orderAt(runtime, turn.session, id, at), turn);
    });
    forgetShownAnswers(runtime, turn.session, ids, turn.at);
    for (const [table, item, statement] of [
      ['shown', SHOWING_ITEM, 'DELETE FROM shown WHERE session = ?'],
      ['windows', WINDOW_ITEM, 'UPDATE windows SET open = 0 WHERE session = ?'],
    ] as const) {
      const at = runtime.db
        .prepare(`SELECT at FROM ${table} WHERE session = ?`)
        .pluck()
        .get(turn.session) as number | undefined;
      if (at !== undefined && older(at, orderAt(runtime, turn.session, item, at), turn))
        runtime.db.prepare(statement).run(turn.session);
    }
    if (hasTurnTable(runtime, 'turn_history')) recordShowingTurn(runtime, turn.session, turn, null);
  }
}
