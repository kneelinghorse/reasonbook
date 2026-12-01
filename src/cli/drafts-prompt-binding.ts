// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Binds a prompt to current project rows while the private runtime excludes concurrent settlement.
// ABOUTME: A busy project retains a local decline intent and its original showing for a later retry.
import { classifyReply, type ReplyClass } from '../tools/rbook/draft-grammar';
import {
  namedApprovalTarget,
  restatesStandingSetting,
  uniqueStandingSetting,
} from '../tools/rbook/draft-question';
import {
  bindExcerpt,
  bindWindow,
  clearCurrentQuestion,
  closeWindow,
  EXCERPT_TTL_MS,
  forgetShownAnswers,
  pendingDeclines,
  readExcerpt,
  readShown,
  retainDeclines,
  takeKeptWithTimes,
  takeShown,
  type DraftRuntime,
} from '../tools/rbook/draft-runtime';
import {
  markDeclined,
  pendingDrafts,
  rawRunner,
  type DraftRow,
  type SqlRunner,
} from '../tools/rbook/proposals';
import { applyRetainedDeclines } from './drafts-decline';
import {
  assertNoNewerDraftTurn,
  recordShowingTurn,
  rememberLegacyShowing,
} from '../tools/rbook/draft-runtime-turns';
import { checkDeadline, openStore, storeTimeout, unexpired } from './drafts-hook-runtime';

export interface PromptOptions {
  readonly dbPath: string;
  readonly rawSessionId: string;
  readonly message: string;
  readonly env: NodeJS.ProcessEnv;
  readonly deadlineAtMs: number;
  readonly now?: number;
  readonly turnClock?: bigint;
}

interface PromptBinding {
  readonly live: DraftRow[];
  readonly bound: DraftRow[];
  readonly carried: DraftRow[];
  readonly reply: ReplyClass | null;
  readonly retainedDecline: boolean;
  readonly retryDecline: boolean;
}

function bindCurrentRows(
  run: SqlRunner,
  runtime: DraftRuntime,
  options: PromptOptions,
  session: string,
  now: number,
  previous: ReturnType<typeof readShown>,
  sequence: string
): PromptBinding {
  checkDeadline(options.deadlineAtMs);
  applyRetainedDeclines(run, runtime);
  const declined = new Set(pendingDeclines(runtime).map((entry) => entry.id));
  const live = unexpired(runtime, pendingDrafts(run), now).filter((row) => !declined.has(row.id));
  const showing = readShown(runtime, session, now);
  // bindPrompt consumed the agent's question before this transaction (clearCurrentQuestion); the
  // operator's reply still answers the draft that question showed (decision 1901).
  const shown = [
    ...new Set([
      ...takeShown(runtime, session, now),
      ...(previous?.currentQuestion ? previous.ids : []),
    ]),
  ];
  const kept = takeKeptWithTimes(runtime, session, now).filter((row) => !shown.includes(row.id));
  const earlier = new Set(kept.map((row) => row.id));
  const ordinaryQuestion = previous?.currentQuestion ? previous.ids[0] : undefined;
  const standingId = previous?.standingSetting ? previous.ids[0] : ordinaryQuestion;
  const named = namedApprovalTarget(
    options.message,
    live,
    (row) => row.id === ordinaryQuestion || shown.includes(row.id) || row.sourceSession === session
  );
  const shownSetting =
    standingId !== undefined && !kept.length
      ? live.find((row) => row.id === standingId)
      : undefined;
  const setting =
    shownSetting &&
    restatesStandingSetting(options.message, shownSetting) &&
    uniqueStandingSetting(shownSetting, live) === shownSetting
      ? shownSetting
      : undefined;
  // "Yes, …" may simultaneously name a different decision and restate the shown
  // numeric setting. Only an unambiguous affirmative identifies an operation.
  const target = named && setting ? undefined : (named ?? setting);
  // Decision 1901: the operator's reply answers the drafts their agent just showed, whatever its
  // class, so a plain yes approves them as a plain no declines them; nobody retypes a choice. A
  // reply naming one live choice, or restating one shown standing setting, binds that draft alone.
  const nameRequired = named !== undefined || setting !== undefined;
  const bound = nameRequired ? [] : live.filter((row) => shown.includes(row.id));
  if (
    target &&
    target.replacedBy === null &&
    readExcerpt(runtime, session, target.id, now)?.reply !== 'decline'
  )
    bound.push(target);
  // A message answers the latest reply. A draft shown before it (carried) takes no evidence from it,
  // whatever its words, so it can never be recorded on words that answered another question; the
  // offer names it so the agent shows it again (critic rounds 1 and 2). A plain yes or no lists it
  // only as a pending reminder (s97-m12).
  const plainAnswer = ['approval', 'decline'].includes(classifyReply(options.message));
  const carried = nameRequired || plainAnswer ? [] : live.filter((row) => earlier.has(row.id));
  const late = !nameRequired && showing !== null && showing.at <= now - EXCERPT_TTL_MS;
  let reply: ReplyClass | null = carried.length ? 'other' : null;
  if (bound.length) reply = nameRequired ? 'approval' : classifyReply(options.message, bound);
  // A yes to a showing older than the excerpt TTL may answer something else: the agent judges it.
  if (late && reply === 'approval') reply = 'other';
  if (nameRequired && !bound.length) forgetShownAnswers(runtime, session, [...shown, ...earlier]);
  const boundIds = bound.map((row) => row.id);
  checkDeadline(options.deadlineAtMs);
  if (
    reply === 'decline' &&
    markDeclined(run, boundIds, new Date(now).toISOString()) !== boundIds.length
  )
    throw new Error(
      'The shown drafts could not all be declined; retry after checking their state.'
    );
  if (reply) {
    if (late || reply === 'decline') {
      bindExcerpt(runtime, session, boundIds, options.message, reply, now, { late, sequence });
    } else
      bindWindow(
        runtime,
        session,
        boundIds,
        options.message,
        setting ? 'standing-setting' : reply,
        now,
        [],
        sequence
      );
  }
  return { live, bound, carried, reply, retainedDecline: false, retryDecline: false };
}

/** Retain a refusal only for rows still pending in this snapshot. */
function retainUnwrittenDecline(
  run: SqlRunner,
  runtime: DraftRuntime,
  options: PromptOptions,
  session: string,
  now: number,
  busy: boolean,
  previous: ReturnType<typeof readShown>
): PromptBinding | null {
  // bindPrompt consumed the agent's question before the failed write; a no still reaches its draft.
  const showing = previous?.currentQuestion ? previous : readShown(runtime, session, now);
  if (!showing) return null;
  const pending = pendingDrafts(run).filter((row) => showing.ids.includes(row.id));
  const retained = new Set(pendingDeclines(runtime).map((row) => row.id));
  const bound = unexpired(runtime, pending, now).filter((row) => !retained.has(row.id));
  if (!bound.length) return null;
  const ids = bound.map((row) => row.id);
  retainDeclines(runtime, ids, now);
  bindExcerpt(runtime, session, ids, options.message, 'decline', now, {
    late: showing.at <= now - EXCERPT_TTL_MS,
  });
  return {
    live: bound,
    bound,
    carried: [],
    reply: 'decline',
    retainedDecline: true,
    retryDecline: busy,
  };
}

function recoverFailedBinding(
  error: unknown,
  runtime: DraftRuntime,
  options: PromptOptions,
  session: string,
  now: number,
  previous: ReturnType<typeof readShown>
): PromptBinding | null {
  const code = (error as { code?: string }).code ?? '';
  const busy = code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
  if (!code.startsWith('SQLITE_')) throw error;
  if (classifyReply(options.message) !== 'decline') {
    if (!busy) throw error;
    // This answer is lost, so no earlier words may stand in for it on the drafts it answered
    // (critic round 2): their stored evidence goes, and the agent shows them again.
    forgetShownAnswers(runtime, session, previous?.ids ?? []);
    takeShown(runtime, session, now);
    process.stderr.write(`drafts unavailable: project busy; answer not saved: ${String(error)}\n`);
    return null;
  }
  process.stderr.write(`drafts unavailable: decline could not be saved: ${String(error)}\n`);
  const reader = openStore(options.dbPath, true, options.deadlineAtMs);
  try {
    return reader.transaction(() =>
      retainUnwrittenDecline(rawRunner(reader), runtime, options, session, now, busy, previous)
    )();
  } finally {
    reader.close();
  }
}

export function bindPrompt(
  runtime: DraftRuntime,
  options: PromptOptions,
  session: string,
  now: number,
  sequence: string
): PromptBinding | null {
  runtime.db.pragma(`busy_timeout = ${storeTimeout(options.deadlineAtMs)}`);
  return runtime.db
    .transaction(() => {
      assertNoNewerDraftTurn(runtime, session, now, sequence);
      rememberLegacyShowing(runtime, session, now);
      recordShowingTurn(runtime, session, { at: now, sequence }, null);
      // A new prompt ends the previous turn, even if its Stop or the next offer is lost.
      closeWindow(runtime, session, now, sequence);
      // The showing this prompt answers. Binding takes it below, so a yes or a no to the agent's
      // question reaches its draft, and a busy store's retained decline still finds it.
      const previous = readShown(runtime, session, now);
      clearCurrentQuestion(runtime, session);
      try {
        checkDeadline(options.deadlineAtMs);
        // The savepoint rolls back the runtime changes too if the project commit fails.
        const binding = runtime.db.transaction(() => {
          const writer = openStore(options.dbPath, false, options.deadlineAtMs);
          try {
            return writer
              .transaction(() =>
                bindCurrentRows(
                  rawRunner(writer),
                  runtime,
                  options,
                  session,
                  now,
                  previous,
                  sequence
                )
              )
              .immediate();
          } finally {
            writer.close();
          }
        })();
        return binding;
      } catch (error) {
        // If recovery also fails, roll back the consumed showing. The independent loss marker
        // will use its original IDs, even if a second SQLite writer could not be acquired.
        return recoverFailedBinding(error, runtime, options, session, now, previous);
      }
    })
    .immediate();
}
