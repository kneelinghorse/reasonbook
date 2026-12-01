// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Shares bounded store and runtime access between draft hooks and prompt offers.
// ABOUTME: Keeps draft expiry and hook busy-timeout semantics identical at both call sites.
import Database from 'better-sqlite3';
import { openDraftRuntime, startsSince, type DraftRuntime } from '../tools/rbook/draft-runtime';
import { classifyReply } from '../tools/rbook/draft-reply';
import {
  draftTurnOrder,
  noteMissedDraftTurn,
  observeDraftShowing,
} from '../tools/rbook/draft-runtime-loss';
import { harnessSessionHash } from '../tools/rbook/harness-session';
import { isReadOnlyAgentSession } from '../tools/rbook/read-only-agent-guard';
import { isExpired, type DraftRow } from '../tools/rbook/proposals';
import { processBusyTimeout } from '../tools/rbook/sqlite-busy';
import { storedTimeMs } from '../tools/rbook/stored-time';
import type { HookInput } from './core';
import { harnessPrompt } from './prompt-origin';

export interface DraftTurn {
  readonly now: number;
  readonly turnClock: bigint;
}

export interface AdmittedDraftTurn extends DraftTurn {
  readonly event: 'prompt' | 'stop';
  readonly dbPath: string;
  readonly input: HookInput;
}

/** Retire an admitted turn if the outer hook abandoned it before draft handling took ownership. */
export function recoverAdmittedDraftTurn(turn: AdmittedDraftTurn, env: NodeJS.ProcessEnv): void {
  const { event, dbPath, input, now, turnClock } = turn;
  const rawSessionId = input.session_id?.trim();
  if (!rawSessionId || isReadOnlyAgentSession(env)) return;
  const message = input.prompt?.trim() ?? '';
  if (event === 'prompt' && (!message || harnessPrompt(message, input.transcript_path))) return;
  const session = harnessSessionHash(rawSessionId);
  const kind =
    event === 'stop' ? 'stop' : classifyReply(message) === 'decline' ? 'decline' : 'prompt';
  noteMissedDraftTurn(
    dbPath,
    env,
    session,
    now,
    kind,
    draftTurnOrder(turnClock),
    observeDraftShowing(dbPath, env, session, now)
  );
}

export function storeTimeout(deadlineAtMs?: number): number {
  const timeout = processBusyTimeout() ?? 250;
  return deadlineAtMs === undefined
    ? timeout
    : Math.max(0, Math.min(timeout, Math.floor(deadlineAtMs - Date.now())));
}

export function openStore(
  dbPath: string,
  readonly: boolean,
  deadlineAtMs?: number
): Database.Database {
  return new Database(dbPath, {
    readonly,
    fileMustExist: true,
    timeout: storeTimeout(deadlineAtMs),
  });
}

export function checkDeadline(deadlineAtMs: number): void {
  if (Date.now() >= deadlineAtMs) throw new Error('draft handling deadline exceeded');
}

export function withRuntime<T>(
  dbPath: string,
  env: NodeJS.ProcessEnv,
  fallback: T,
  action: (runtime: DraftRuntime) => T
): T {
  const runtime = openDraftRuntime(dbPath, env, { timeoutMs: storeTimeout() });
  if (!runtime) return fallback;
  try {
    return action(runtime);
  } finally {
    runtime.close();
  }
}

export function unexpired(runtime: DraftRuntime | null, rows: DraftRow[], now: number): DraftRow[] {
  return rows.filter(
    (row) => !isExpired(row, runtime ? startsSince(runtime, storedTimeMs(row.createdAt)) : 0, now)
  );
}
