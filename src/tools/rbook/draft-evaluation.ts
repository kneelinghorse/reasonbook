// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Evaluates whether an operator's answered draft may become a record and how approval is known.
// ABOUTME: Refusals preserve draft lifecycle rules, late-answer evidence and pending-decline protection.

import * as path from 'path';
import { isDeepStrictEqual } from 'node:util';
import { contradictsAnswer, decisionEvidence, type DecisionAnswer } from './draft-decision-answer';
import { currentCodexRequest } from '../../codex-request-context';
import { formatCliRemedy, remedyCommand } from '../../utils/cli-remedy';
import { sanitizeContentField } from '../../intelligence/content-sanitizer';
import type { RbookDatabaseClient } from './client';
import { CONTENT_FLOOR, classifyReply, draftCoverage, recordStatesDraft } from './draft-grammar';
import {
  openDraftRuntime,
  readExcerpt,
  startsSince,
  pendingDeclines,
  type StoredExcerpt,
} from './draft-runtime';
import { EXACT_LINE, namedApprovalTarget, restatesStandingSetting } from './draft-question';
import { boundErrorValue, ERROR_FIELD_LIMIT } from './error-bounds';
import { RBOOK_ERROR_CODES } from './errors';
import {
  clientRunner,
  draftLabel,
  getDraft,
  isExpired,
  latestRevision,
  newestPending,
  parseDraftId,
  proposalsTableExists,
  type ApprovalMode,
  type DraftRow,
  type SqlRunner,
} from './proposals';
import { currentSessionOwner } from './session-owner';
import { storedTimeMs } from './stored-time';
import { currentToolProjectResolution } from './tool-call-context';
import type { RbookToolError } from './types';

export interface DraftEvaluation {
  readonly draft: DraftRow;
  readonly label: string;
  readonly mode: ApprovalMode;
  /** The operator's reply bound to the draft, as the hook kept it. */
  readonly words: string;
  /** s97-m12: the share of the draft's own subject the content holds (draftCoverage). */
  readonly coverage: number;
  /** Private evidence for the transaction recheck. Never part of the public approval echo. */
  readonly answer?: DecisionAnswer;
}

/** A stored class alone cannot attest an older hook's approval or its target. */
export function namesApprovedDraft(excerpt: StoredExcerpt | null, draft: DraftRow): boolean {
  return (
    excerpt?.reply === 'approval' &&
    excerpt.windowSize === 1 &&
    (excerpt.standingSetting
      ? !excerpt.late && restatesStandingSetting(excerpt.message, draft)
      : namedApprovalTarget(excerpt.message, [draft]) === draft)
  );
}

/** The recording server's harness session hash, or null when it writes as a process. */
export function harnessSessionOf(dbPath: string): string | null {
  const owner = currentSessionOwner(dbPath);
  return owner.kind === 'external' && owner.key.startsWith('ext:') ? owner.key.slice(4) : null;
}

/** Where a record is, as a person reads it: a profile line has no id of its own. */
const recordedAs = (recordId: string): string =>
  recordId === 'profile' ? 'recorded in the operator profile' : `recorded as ${recordId}`;

function notPending(
  draft: DraftRow,
  label: string,
  run: SqlRunner,
  expired: (row: DraftRow) => boolean | null
): RbookToolError {
  // s100-m02 (verification rounds 1 and 2): a replaced draft names where its chain ends, which may
  // be recorded already, declined or expired, rather than the next link alone.
  const end =
    draft.outcome === 'replaced' && draft.replacedBy
      ? getDraft(run, latestRevision(run, draft.replacedBy))
      : undefined;
  const expiry = end?.outcome === 'pending' ? expired(end) : undefined;
  const live = expiry === false;
  const endState = !end
    ? ''
    : end.recordId
      ? `, ${recordedAs(end.recordId)}`
      : end.outcome === 'declined'
        ? ', which the operator declined'
        : expiry === true
          ? ', which expired unanswered'
          : '';
  const states: Record<string, string> = {
    approved: `was already approved and ${draft.recordId ? recordedAs(draft.recordId) : 'recorded'}`,
    declined: 'was declined by the operator',
    replaced: end
      ? `was replaced by its revision ${draftLabel(end.id)}${endState}`
      : 'was replaced by a revision',
    answered: `was answered by ${draft.recordId === 'profile' ? 'a line in the operator profile' : `a record (${draft.recordId ?? 'unknown'})`}`,
  };
  // The choice is recorded already: by this draft, by the record that answered it, or at its end.
  const recorded =
    end?.recordId ??
    (draft.outcome === 'approved' || draft.outcome === 'answered' ? draft.recordId : null);
  return {
    code: RBOOK_ERROR_CODES.DRAFT_NOT_PENDING,
    message: `Draft ${label} ${states[draft.outcome] ?? `is ${draft.outcome}`}; nothing was recorded.`,
    suggestion: live
      ? `Record the revision instead, with fromDraft="${draftLabel(end!.id)}", once the operator approves it.`
      : expiry === null
        ? 'The revision’s availability could not be checked. Read the drafts after the runtime becomes available.'
        : recorded
          ? `Nothing to record from this draft: its choice is ${recordedAs(recorded)}.`
          : 'Nothing to record from this draft. Propose the choice again with a Would record line if it still matters.',
  };
}

/** The refusal for a draft the operator has not plainly approved here. */
export function approvalRequired(
  draft: DraftRow,
  label: string,
  why: string,
  projectRoot: string
): RbookToolError {
  const codexRemedy = currentCodexRequest()
    ? ' Keep one Codex conversation running. Separate codex exec / codex exec resume runs end the session.'
    : '';
  let message = `Draft ${label} (${draft.kind}) was not recorded: ${why}`;
  let suggestion = (text: string) =>
    `Ask whether to record it, then end your reply with "Would record (${draft.kind}): ${text}" (revised if needed); the operator's plain yes approves it. Never ask them to retype it.${codexRemedy}`;
  if (draft.kind === 'decision') {
    const verb = `drafts settle --draft ${label} --decision N`;
    const prefix = 'If a recorded decision already answers it, try ';
    let remedy = formatCliRemedy(verb, { projectRoot, resolvedBy: 'explicit' });
    if (
      projectRoot.length > 120 ||
      JSON.stringify(prefix + remedy + '.' + codexRemedy).length > ERROR_FIELD_LIMIT
    ) {
      const root = currentToolProjectResolution()?.projectRoot;
      const hasProjectLine =
        root === projectRoot && remedy.startsWith('`') && boundErrorValue(root) === root;
      const slot = hasProjectLine ? "the root on this answer's Project: line" : 'the project root';
      remedy = `\`${remedyCommand()} ${verb} --project-root "<${slot}>"\` (POSIX shell)`;
      message += hasProjectLine
        ? ' Use the exact root on this answer’s Project: line, shell-quoted.'
        : ' Use the exact project root, shell-quoted.';
    }
    message += ` If settlement fails, leave it pending until it expires. If approved but unbound, record without fromDraft. Never ask them to name or retype it. If open, read drafts list privately, ${EXACT_LINE} Preserve URL queries, backticks and spaces.`;
    suggestion = (text) =>
      `${prefix}${remedy}.${codexRemedy}${text ? ` Choice begins "${text}".` : ''}`;
  }
  // Shrink the preview first so JSON escapes cannot crowd out the Codex remedy.
  const quoted = Array.from(draft.text, (char) =>
    char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char
  ).join('');
  let room = 80;
  while (JSON.stringify(suggestion(quoted.slice(0, room))).length > ERROR_FIELD_LIMIT && room > 0)
    room -= 10;
  return {
    code: RBOOK_ERROR_CODES.APPROVAL_REQUIRED,
    message,
    suggestion: suggestion(quoted.slice(0, Math.max(room, 0))),
  };
}

/**
 * s106-m02 (#870): a draft's own text, for a fromDraft record sent without content. Null when the
 * id is malformed or names no draft, so the evaluation that follows makes that refusal.
 */
export function draftOwnText(client: RbookDatabaseClient, fromDraft: unknown): string | null {
  const id = parseDraftId(
    typeof fromDraft === 'string' || typeof fromDraft === 'number' ? fromDraft : null
  );
  if (id === null) return null;
  const run = clientRunner(client);
  return proposalsTableExists(run) ? (getDraft(run, id)?.text ?? null) : null;
}

/** Which draft, whether it can still be recorded, and how its approval is known. */
export function evaluateDraft(
  client: RbookDatabaseClient,
  fromDraft: unknown,
  content: string,
  env: NodeJS.ProcessEnv,
  now: number,
  previous?: DraftEvaluation
):
  | { ok: true; value: DraftEvaluation; declines: ReturnType<typeof pendingDeclines> }
  | { ok: false; error: RbookToolError } {
  const id = parseDraftId(
    typeof fromDraft === 'string' || typeof fromDraft === 'number' ? fromDraft : null
  );
  if (id === null)
    return {
      ok: false,
      error: {
        code: RBOOK_ERROR_CODES.INVALID_PARAMETER,
        message: `fromDraft must be a draft id such as "P3"; got ${JSON.stringify(fromDraft)}.`,
        field: 'fromDraft',
        providedValue: fromDraft,
        suggestion:
          "Use the id Reasonbook gave the draft (P<n>), or record without fromDraft, with the decision's text as content.",
      },
    };
  const label = draftLabel(id);
  const run = clientRunner(client);
  const draft = proposalsTableExists(run) ? getDraft(run, id) : undefined;
  if (!draft)
    return {
      ok: false,
      error: {
        code: RBOOK_ERROR_CODES.DRAFT_NOT_FOUND,
        message: `No draft ${label} in this project's store; nothing was recorded.`,
        suggestion: `Check the project (projectRoot) and the id with ${formatCliRemedy('drafts list', { projectRoot: path.resolve(client.path, '../../..') })}, or record without fromDraft, with the decision's text as content.`,
      },
    };
  // A locked runtime can withhold a revision hint but cannot undo the recorded outcome.
  if (draft.outcome !== 'pending') {
    const expired = (row: DraftRow) => {
      let runtime;
      try {
        runtime = openDraftRuntime(client.path, env, { readonly: true });
        return isExpired(row, runtime ? startsSince(runtime, storedTimeMs(row.createdAt)) : 0, now);
      } catch (error) {
        if (!(error as NodeJS.ErrnoException | null)?.code?.startsWith('SQLITE_')) throw error;
        return null;
      } finally {
        runtime?.close();
      }
    };
    return { ok: false, error: notPending(draft, label, run, expired) };
  }
  const refuse = (why: string) => ({
    ok: false as const,
    error: approvalRequired(draft, label, why, path.resolve(client.path, '../../..')),
  });
  let session;
  let runtime;
  let evidence;
  try {
    session = harnessSessionOf(client.path);
    runtime = openDraftRuntime(client.path, env, { readonly: true });
    if (draft.kind === 'decision' && runtime && session)
      evidence = decisionEvidence(runtime, session, id, storedTimeMs(draft.createdAt), now);
  } catch (error) {
    runtime?.close();
    // Keep marker integrity failures loud. An unreadable SQLite runtime proves no approval.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (draft.kind !== 'decision' || !code?.startsWith('SQLITE_')) throw error;
    return refuse('the private approval evidence is unavailable.');
  }
  try {
    if (
      evidence?.declined ??
      (runtime && pendingDeclines(runtime).some((entry) => entry.id === id))
    )
      return {
        ok: false,
        error: {
          code: RBOOK_ERROR_CODES.DRAFT_NOT_PENDING,
          message: `The operator declined draft ${label}; its store write is pending and nothing was recorded.`,
          suggestion: 'Do not record it. A later prompt or reply retries saving the decline.',
        },
      };
    const starts =
      evidence?.starts ?? (runtime ? startsSince(runtime, storedTimeMs(draft.createdAt)) : 0);
    if (isExpired(draft, starts, now))
      return {
        ok: false,
        error: {
          code: RBOOK_ERROR_CODES.DRAFT_NOT_PENDING,
          message: `Draft ${label} expired unanswered (7 days or 3 session starts); an expired draft is never recorded.`,
          suggestion: 'Propose the choice again with a Would record line if it still matters.',
        },
      };
    // s106-m02: a draft whose own text holds a tool-call tag outside backticks is cut by the content
    // sanitizer however it is sent. Where the cut copy cannot pass a check, no resend in the draft's
    // own words succeeds, so the refusal says why instead of naming one. Decided from the draft's
    // text, whatever content the caller sent.
    const cut = sanitizeContentField(draft.text);
    const sentCut = cut.wasModified && content.trim() === cut.cleaned.trim();
    const cutRemedy = `${label}'s own text holds a tool-call tag outside backticks, which the content sanitizer cuts, so it cannot be recorded in its own words. End your reply with a revised Would record${draft.kind === 'decision' ? '' : ` (${draft.kind})`} line that quotes the tag in backticks, so the operator approves that text.`;
    // s97-m12: a revision shown after the operator plainly approved this draft leaves that approval
    // with this draft's own words only (learning #481).
    if (draft.replacedBy !== null && draft.text !== content) {
      // Its revision may itself have been revised: name the newest still pending (critic round 2),
      // and none when the operator declined them all (s100-m02, verification round).
      const newest = newestPending(run, draft.id);
      return {
        ok: false,
        error: {
          code: RBOOK_ERROR_CODES.INVALID_PARAMETER,
          message: `Draft ${label} was revised by ${draftLabel(draft.replacedBy)} after the operator approved it, so their approval records only ${label}'s own words.`,
          field: 'content',
          // s106-m02: fromDraft without content is the resend that states the draft exactly.
          suggestion: cut.wasModified
            ? cutRemedy
            : newest === draft.id
              ? `Send fromDraft without content to record ${label} exactly as the operator approved it.`
              : `Send fromDraft without content to record ${label} exactly as the operator approved it, or record ${draftLabel(newest)} once the operator answers it.`,
        },
      };
    }
    // s97-m12: measured on the draft's own subject, so a short content does not stand for all of it.
    const coverage = draftCoverage(draft.text, content);
    if (coverage < CONTENT_FLOOR)
      return {
        ok: false,
        error: {
          code: RBOOK_ERROR_CODES.INVALID_PARAMETER,
          message: sentCut
            ? `Draft ${label}'s own text holds a tool-call tag outside backticks, which the content sanitizer cuts; what is left does not state the draft.`
            : `The content does not state draft ${label} ("${draft.text.slice(0, 120)}"); the operator's approval covers only what the draft said.`,
          field: 'content',
          // s107-m02: fromDraft alone is refused for any cut draft below, so it is never the remedy.
          suggestion: cut.wasModified
            ? cutRemedy
            : `Send fromDraft without content to record ${label} in its own words, or restate its decision with any nuance folded in. If the decision itself changed, end your reply with a revised Would record line so the operator approves the new text, or record it without fromDraft.`,
        },
      };
    const answer = evidence?.answer ?? undefined;
    const excerpt =
      draft.kind === 'decision'
        ? answer === 'stale'
          ? null
          : answer
        : session && runtime
          ? readExcerpt(runtime, session, id, now)
          : null;
    if (excerpt?.reply === 'decline')
      return {
        ok: false,
        error: {
          code: RBOOK_ERROR_CODES.DRAFT_NOT_PENDING,
          message: `The operator declined draft ${label}; nothing was recorded.`,
          suggestion: 'Do not record it. Propose a different choice with a new Would record line.',
        },
      };
    // s107-m02 (#876): with the tag late enough that the cut copy passed the coverage check above,
    // a constraint or rule draft was written cut short and a profile line with its raw tag, under a
    // receipt that said "written as drafted", and a decision sent in its own words was recorded cut
    // short. Each is refused here, so nothing is written and the draft stays pending; a decision
    // restated in other words still records, as the agent's own judgment.
    if (cut.wasModified && (draft.kind !== 'decision' || recordStatesDraft(cut.cleaned, content)))
      return {
        ok: false,
        error: {
          code: RBOOK_ERROR_CODES.INVALID_PARAMETER,
          message: `Draft ${label}'s own text holds a tool-call tag outside backticks, which the content sanitizer cuts, so it cannot be recorded as drafted; nothing was recorded and ${label} stays pending.`,
          field: 'content',
          suggestion: cutRemedy,
        },
      };
    if (answer === 'stale') return refuse('this reply cannot be verified for the current turn.');
    if (answer && contradictsAnswer(answer, draft, run))
      return refuse('the stored reply conflicts with the approval evidence.');
    if (draft.kind === 'decision' && session && !runtime)
      return refuse('the private approval evidence is unavailable.');
    if (!excerpt)
      return refuse(
        draft.kind === 'decision'
          ? 'no usable reply here. Only timely plain approvals last across turns, for up to two hours.'
          : 'the operator has not answered it in this conversation within the last two hours.'
      );
    if (excerpt.reply === 'question')
      return refuse(
        draft.kind === 'decision'
          ? 'the operator asked about it. Answer the question first.'
          : 'the operator asked about it; answer the question and end with its Would record line again, so their next reply can approve it.'
      );
    const plain = excerpt.reply === 'approval' && !excerpt.late;
    if (
      draft.kind === 'decision' &&
      plain &&
      classifyReply(excerpt.message) !== 'approval' &&
      !namesApprovedDraft(excerpt, draft)
    )
      return refuse('the stored words do not verify a plain approval of this draft.');
    if (draft.kind !== 'decision' && !plain)
      return refuse(
        excerpt.late
          ? `the operator's approval of this ${draft.kind} arrived late.`
          : `a ${draft.kind} is written only on the operator's plain yes, and their reply was not one.`
      );
    const single = plain && (excerpt.windowSize === 1 || namesApprovedDraft(excerpt, draft));
    const mode: ApprovalMode =
      single && (draft.kind !== 'decision' || draft.text === content) ? 'approved' : 'agent-judged';
    const value = { draft, label, mode, words: excerpt.message, coverage, answer };
    if (previous && !isDeepStrictEqual(previous, value))
      return refuse('the draft or its approval evidence changed before recording.');
    return { ok: true, value, declines: evidence?.declines ?? [] };
  } finally {
    runtime?.close();
  }
}
