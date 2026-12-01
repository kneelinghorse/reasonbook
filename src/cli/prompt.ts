// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Pending drafts are offered and bound first (s93-m06); then the first eligible prompt recalls five
// ABOUTME: decision previews and later prompts three unseen matches, all inside the hook's time and text budgets.

import type { HookDelivery, HookVerbContext } from '../cli';
import {
  frameForeignInline,
  isForeignProject,
  provenanceTag,
} from '../intelligence/provenance-frame';
import { recallFirstPrompt, type RecallResult } from '../tools/rbook/first-prompt-recall';
import type { RenderedContext } from '../tools/rbook/rendered-context';
import { previewText } from '../tools/rbook/text-preview';
import { conflictMark, CONFLICT_POINTER } from '../tools/rbook/record-conflict-marks';
import { CliStoreError, hookStore, HOOK_CAPS } from './core';
import { captureToolCall } from '../tools/rbook/tool-call-context';
import { deliverPromptRecall } from './recall-runtime';
import { recallLaterPrompt, skipLaterPrompt } from './later-prompt-recall';
import type { PreparedOffer } from './drafts-hook';
import { harnessPrompt } from './prompt-origin';
import { observeDrafts } from './telemetry';
import { cliCommand } from '../utils/cli-remedy';
import { preparePromptReviewThreshold } from './review-threshold';

/** Keep every recalled decision and its marks as room contracts. */
export function renderFirstPrompt(
  result: RecallResult,
  cap: number = HOOK_CAPS.prompt!
): RenderedContext {
  const marked = renderRecall(result, cap, false);
  if (marked.text.length <= cap) return marked;
  // At the smallest room a line can need both a lifecycle mark and a conflict mark.
  const bare = renderRecall(result, cap, true);
  return bare.text.length <= cap ? bare : renderRecall(result, cap, true, true);
}

/** Keep all selected IDs: divide the available preview space instead of chopping off item five. */
function renderRecall(
  result: RecallResult,
  cap: number,
  bareMarks: boolean,
  compact = false
): RenderedContext {
  const items = result.items.slice(0, 5);
  if (!items.length) return { text: '', returnedIds: [], items: [] };
  const lifecycleAvailable = !result.warnings.some((warning) => warning.startsWith('recall_due_'));
  const header = 'Relevant decisions:\n';
  // s96-m12: a decision in conflict on a shared record is marked, and the pointer says how to settle it.
  const conflicted = items.some((item) => item.conflicts?.length);
  const pointer = compact
    ? '\nrbook_decisions(action="show",decisionId=N).'
    : `\nRead with rbook_decisions(action="show", decisionId=N).${conflicted ? ` ${CONFLICT_POINTER}` : ''}`;
  const perItem = Math.floor(
    (cap - header.length - pointer.length - (items.length - 1)) / items.length
  );
  let text = header;
  const spans: Array<{ typedId: string; start: number; end: number }> = [];
  const returnedIds: string[] = [];
  for (const item of items) {
    if (spans.length) text += '\n';
    const typedId = `d:${item.id}`;
    const lifecycle =
      item.status === 'archived' ? 'archived' : item.dueForReview ? 'due for review' : '';
    const state = lifecycleAvailable ? lifecycle : '';
    const mark =
      compact && state && item.conflicts?.length
        ? `[${state === 'archived' ? state : 'due'}, conflict] `
        : `${conflictMark(item.conflicts, bareMarks)}${state ? `[${state}] ` : ''}`;
    const prefix = `  • ${typedId} ${mark}`;
    const foreign = isForeignProject(item.projectId, result.localProjectId);
    const source = provenanceTag(item.projectId);
    const framing = foreign ? frameForeignInline('', source).length : 0;
    const preview = previewText(item.text, Math.max(1, perItem - prefix.length - framing)).preview;
    const line = prefix + (foreign ? frameForeignInline(preview, source) : preview);
    const start = text.length;
    text += line;
    spans.push({ typedId, start, end: text.length });
    if (!foreign) returnedIds.push(typedId);
  }
  return { text: text + pointer, returnedIds, items: spans };
}

/** Recall is skipped, and not consumed, when the offers leave it less room than this (B16). */
export const MIN_RECALL_ROOM = 300;

/** The offers, then the recall context, with the recall's spans moved past the offers. */
function afterOffers(offers: string, context: RenderedContext): RenderedContext {
  const shift = offers.length + 2;
  return {
    text: `${offers}\n\n${context.text}`,
    returnedIds: context.returnedIds,
    items: context.items.map((item) => ({
      ...item,
      start: item.start + shift,
      end: item.end + shift,
    })),
  };
}

/**
 * Telemetry and ambient checks already ran. Drafts come first, before any skip rule (the design's
 * critic 1, N6): an "approved" is exactly the short reply the later-prompt skip drops. No nonempty
 * prompt means no first-attempt claim.
 */
export async function run(ctx: HookVerbContext): Promise<string | HookDelivery | null> {
  const query = ctx.input.prompt?.trim();
  const rawSessionId = ctx.input.session_id?.trim();
  if (!query || !rawSessionId) return null;
  const store = hookStore(ctx.resolution);
  if (!store) return null;
  const deadlineAtMs = ctx.deadlineAtMs ?? Date.now() + 800;
  const threshold = preparePromptReviewThreshold(ctx.io, deadlineAtMs);
  const drafts = await import('./drafts-hook');
  let offer: PreparedOffer = drafts.NO_OFFER;
  // s97-m12: a prompt the harness sent itself binds no draft and takes no shown set; the operator's
  // next message finds the drafts still shown (decision #1511).
  if (!harnessPrompt(ctx.input.prompt ?? '', ctx.input.transcript_path))
    try {
      // The prompt hook runs as a read; its draft step writes (a decline, a first-offer time) to the
      // carve-out proposals table, so it is classified as the write it is (the plan critic, N8).
      offer = (
        await captureToolCall('write', async () => {
          const turn = ctx.claimDraftTurn?.();
          if (turn === null) return drafts.NO_OFFER;
          return drafts.prepareOffer(
            {
              dbPath: store.dbPath,
              rawSessionId,
              message: ctx.input.prompt ?? '',
              env: ctx.io.env,
              deadlineAtMs,
              ...turn,
            },
            {
              projectRoot: store.projectRoot,
              command:
                ctx.hookSource === 'rbook-plugin' || ctx.hookSource === 'rbook-codex-plugin'
                  ? cliCommand()
                  : undefined,
            }
          );
        })
      ).value;
    } catch (error) {
      // Drafts that cannot be read must not take recall down with them; the hook's one stderr line
      // says so (it is held and printed once, after the output).
      process.stderr.write(
        `drafts unavailable: ${error instanceof Error ? error.message : String(error)}\n`
      );
    }
  const offers = offer.text;
  const room = HOOK_CAPS.prompt! - (offers ? offers.length + 2 : 0);
  const reviewThreshold = room >= MIN_RECALL_ROOM ? await threshold : undefined;
  return {
    deliver: async (emit) => {
      let attempted = false;
      let deliveredOffers = false;
      const emitRecall = (context: RenderedContext): string => {
        attempted = true;
        if (!offers) return emit(context);
        // The recall runtime matches its spans against the recall text: hand back that part only.
        const result = emit(afterOffers(offers, context));
        deliveredOffers = result.startsWith(offers + '\n\n');
        return result.slice(offers.length + 2);
      };
      try {
        try {
          deliverPromptRecall(
            { dbPath: store.dbPath, rawSessionId, env: ctx.io.env, deadlineAtMs },
            (first, seen) => {
              if (!first && skipLaterPrompt(query)) return null;
              if (room < MIN_RECALL_ROOM) return null;
              const options = { deadlineAtMs, reviewThreshold };
              const result = first
                ? recallFirstPrompt(store.dbPath, query, options)
                : recallLaterPrompt(store.dbPath, query, seen, options);
              if (!result.available)
                throw new CliStoreError(
                  result.warnings.join('; ') || 'first-prompt recall unavailable'
                );
              for (const warning of result.warnings)
                if (warning.startsWith('recall_due_')) process.stderr.write(`${warning}\n`);
              return renderFirstPrompt(result, room);
            },
            emitRecall
          );
        } catch (error) {
          // A failed recall must not swallow the offer: the operator's answer depends on it.
          if (!offers || attempted) throw error;
        }
        if (offers && !attempted) deliveredOffers = emit(offers) === offers;
      } finally {
        // Even a recall bookkeeping failure after stdout cannot undo an already delivered offer.
        if (deliveredOffers) {
          observeDrafts(ctx.io, {
            draftsOffered: offer.offered,
            ...(offer.reply ? { draftReply: offer.reply } : {}),
          });
          await captureToolCall('write', async () => offer.commit());
        }
      }
    },
  };
}
