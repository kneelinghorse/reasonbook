// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Fits complete draft instructions, warnings and reminders into the prompt's UTF-16 budget.
// ABOUTME: Returns the identities of the drafts and retained lines actually present in that text.
import type { ReplyClass } from '../tools/rbook/draft-grammar';
import { DRAFT_QUESTIONS, EXACT_LINE } from '../tools/rbook/draft-question';
import { draftLabel, type DraftRow } from '../tools/rbook/proposals';
import { formatCliRemedy } from '../utils/cli-remedy';
import type { UnkeptNote } from './drafts-unkept-notes';

export const OFFER_TEXT_MAX = 1000;

export interface OfferRemedyTarget {
  readonly projectRoot: string;
  readonly command?: string;
}

const KIND_NOTE: Readonly<Partial<Record<DraftRow['kind'], string>>> = {
  constraint: ' It is recorded as a constraint, and only on the operator’s approval.',
  rule: ' It is recorded as a standing rule (an evergreen learning), and only on the operator’s approval.',
  profile: ' It is a line for the operator profile, written only on the operator’s approval.',
};

function excerpt(text: string, max: number): string {
  const sample = text.slice(0, max + 1);
  const flat = sample.replace(/\s+/g, ' ').trim();
  if (sample.length === text.length && flat.length <= max) return flat;
  // Keep a supplementary character whole when the preview ends between its surrogate halves.
  return `${flat
    .slice(0, max - 1)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .trimEnd()}…`;
}

interface Entry {
  readonly id?: number;
  readonly position?: number;
  readonly canSettle?: boolean;
  readonly compact: string;
  readonly expand: (maxExcerpt: number) => string;
}

type Role = 'bound' | 'declined' | 'carried' | 'pending' | 'later';
const ASK_IF_OPEN = ' Unless a recorded decision already answers it,';

function draftEntry(draft: DraftRow, role: Role): Entry {
  const label = draftLabel(draft.id);
  const target = `${label} (${draft.kind})`;
  let head: string;
  switch (role) {
    case 'bound':
    case 'declined':
      head = `Draft ${target}:`;
      break;
    case 'carried':
      head = `Draft ${target} was shown before your last reply and not answered since.`;
      break;
    case 'later':
      head = `From an earlier session, awaiting the operator: ${target}`;
      break;
    case 'pending':
      head = `Still pending: ${target}`;
      break;
  }
  const evidence = draft.evidence.length ? ' Evidence attached.' : ' No evidence.';
  const outside =
    draft.outsideContent === 1
      ? ' This session read outside content.'
      : draft.outsideContent === 0
        ? ' No outside content seen.'
        : ' Outside content unknown.';
  if (role === 'declined') {
    const text = head + evidence + outside;
    // The outcome is visible, but a decline is never counted or stamped as an offer.
    return { compact: text, expand: () => text };
  }
  const reminder = role !== 'bound';
  const approval =
    role === 'carried'
      ? 'This reply cannot approve it.'
      : 'Record unbound approvals without fromDraft.';
  const decision = `${ASK_IF_OPEN} read drafts list privately. ${approval}`;
  const ask = !reminder
    ? ''
    : draft.kind === 'decision'
      ? `${decision} If open, ${EXACT_LINE}`
      : `${ASK_IF_OPEN} ask once in plain words; a yes approves it.`;
  return {
    id: draft.id,
    canSettle: reminder && draft.kind === 'decision',
    compact: head + evidence + outside + ask,
    expand: (maxExcerpt) => {
      const names = draft.evidence.slice(0, 3);
      const sources =
        names.length && names.every((name) => name.length <= 300 && !/[\r\n]/u.test(name))
          ? ` It names ${names.join(', ')}.`
          : evidence;
      const prefix = role === 'bound' && maxExcerpt === 300 ? `Reasonbook draft ${target}:` : head;
      let text = `${prefix} "${excerpt(draft.text, maxExcerpt)}".${KIND_NOTE[draft.kind] ?? ''}${sources}${outside}`;
      if (reminder) {
        text +=
          draft.kind === 'decision'
            ? `${decision} Never ask them to retype. If open, send only full text, a blank line and "${DRAFT_QUESTIONS.decision}" For technical text, ${EXACT_LINE}`
            : `${ASK_IF_OPEN} use drafts list and send only the full text, a blank line and "${DRAFT_QUESTIONS[draft.kind]}"; a yes approves it. If unbound, show it again with that question. Never ask them to retype it.`;
      }
      return text;
    },
  };
}

function instruction(
  reply: ReplyClass | null,
  bound: readonly DraftRow[],
  retained: boolean
): string {
  if (!reply || !bound.length) return '';
  const targets =
    bound.length <= 3 ? bound.map((d) => draftLabel(d.id)).join(', ') : 'the shown drafts';
  if (reply === 'decline')
    return retained
      ? `The decline request for ${targets} is retained until the project can save it. Leave it pending.`
      : `The operator declined ${targets}; ${bound.length === 1 ? 'it is' : 'they are'} not recorded.`;
  if (reply === 'approval' && bound.length === 1) {
    const exact = bound[0].kind === 'decision' ? '' : 'Use the standing draft’s exact words. ';
    return `${exact}The operator’s message is a plain approval of ${targets}: record it now with rbook_decisions(action="record", fromDraft="${targets}").${bound[0].kind === 'decision' ? ' A record that adds to the draft reads agent-judged.' : ''}`;
  }
  // Decision 1901: the operator answers in their own way and never retypes a choice. Several
  // drafts approved at once each record, as the agent's judgment of that one reply.
  if (reply === 'approval')
    return `The operator’s message approves ${targets} together: record each now with rbook_decisions(action="record", fromDraft="P<n>"); several at once read agent-judged.`;
  // A question here is about the drafts (the reply grammar reads other questions as other), so
  // it gets an answer and the line again; the operator's next plain yes approves it.
  if (reply === 'question') {
    const lines = bound.length === 1 ? 'its Would record line' : 'their Would record lines';
    const pending = `Answer the question. Leave ${targets} pending`;
    return bound.some((draft) => draft.kind === 'decision')
      ? `${pending}. Read the exact text privately in drafts list and end with ${lines} again, revised if needed. Never use a preview or ask them to retype it.`
      : `${pending}, and end with ${lines} again, revised if needed, so the operator's next reply can approve. Never ask them to restate or retype a choice.`;
  }
  const standing = bound.some((draft) => draft.kind !== 'decision')
    ? ' A constraint, rule or profile line needs a plain yes: end your reply with its Would record line again, revised if needed.'
    : '';
  // With only standing lines bound, the server refuses this reply, so no record is offered.
  const record = bound.some((draft) => draft.kind === 'decision')
    ? `If this message approves ${targets} as drafted, use fromDraft only this turn (agent-judged). Record amendments without fromDraft. Otherwise leave it pending.`
    : `Leave ${targets} pending.`;
  return `${record} Never ask them to restate or retype a choice.${standing}`;
}

/** Reserve the small entries before expanding any one excerpt or evidence list. */
export function renderOffer(
  notes: readonly UnkeptNote[],
  bound: readonly DraftRow[] = [],
  carried: readonly DraftRow[] = [],
  reminders: readonly { draft: DraftRow; later: boolean }[] = [],
  reply: ReplyClass | null = null,
  retainedDecline = false,
  target?: OfferRemedyTarget
): { text: string; ids: number[]; positions: number[] } {
  const header = instruction(reply, bound, retainedDecline);
  const entries: Entry[] = notes.map((note) => ({
    position: note.position,
    compact: note.compact,
    expand: () => note.full,
  }));
  for (const draft of bound)
    entries.push(draftEntry(draft, reply === 'decline' ? 'declined' : 'bound'));
  const reminderStart = entries.length;
  for (const draft of carried) entries.push(draftEntry(draft, 'carried'));
  for (const item of reminders)
    entries.push(draftEntry(item.draft, item.later ? 'later' : 'pending'));

  const omittedLine = (n: number) => `${n} more entries omitted.`;
  const compactCost = (entry: Entry) => entry.compact.length + 1;
  const entriesCost = entries.reduce((sum, entry) => sum + compactCost(entry), 0);
  const selectionLimit = (start: number) =>
    start + entriesCost > OFFER_TEXT_MAX
      ? OFFER_TEXT_MAX - omittedLine(entries.length).length - 1
      : OFFER_TEXT_MAX;
  // Include the newline in the cost of each line. A missing header needs no leading newline.
  const initial = header ? header.length : -1;
  let used = initial;
  const selected: Entry[] = [];
  const select = (entry: Entry, limit: number, reserved = 0) => {
    const cost = compactCost(entry);
    if (used + cost + reserved > limit) return;
    selected.push(entry);
    used += cost;
  };
  // Preserve the notes from Stop and any current answer before spending space on reminders.
  const baseLimit = selectionLimit(initial);
  for (const entry of entries.slice(0, reminderStart)) select(entry, baseLimit);
  const priorityCount = selected.length;
  const reminderEntries = entries.slice(reminderStart);
  const command =
    target && reminderEntries.some((entry) => entry.canSettle)
      ? formatCliRemedy(
          'drafts settle --draft P<n> --decision N',
          { projectRoot: target.projectRoot, resolvedBy: 'explicit' },
          target.command
        )
      : '';
  const settleLine = command.startsWith('`')
    ? `If recorded, run ${command}. If refused, leave the draft pending until it expires.`
    : '';
  // Reserve one compact decision with the command so it never describes an omitted entry.
  const settleCost = settleLine.length + 1;
  const withSettle = used + settleCost;
  const settleLimit = selectionLimit(initial + settleCost);
  let required = settleLine
    ? reminderEntries.find(
        (entry) => entry.canSettle && withSettle + compactCost(entry) <= settleLimit
      )
    : undefined;
  const includeSettle = required !== undefined;
  if (includeSettle) used = withSettle;
  const limit = includeSettle ? settleLimit : baseLimit;
  for (const entry of reminderEntries) {
    if (entry === required) required = undefined;
    select(entry, limit, required ? compactCost(required) : 0);
  }
  const omitted = entries.length - selected.length;
  if (omitted) used += omittedLine(omitted).length + 1;
  const lines = selected.map((entry) => entry.compact);
  // First give each delivered row its sources, kind note and short excerpt where they fit.
  // Spend any remaining room on fuller previews. Never split a structured entry around punctuation.
  for (const size of [80, 300]) {
    selected.forEach((entry, index) => {
      const richer = entry.expand(size);
      const delta = richer.length - lines[index].length;
      if (used + delta <= OFFER_TEXT_MAX) {
        lines[index] = richer;
        used += delta;
      }
    });
  }
  if (includeSettle) lines.splice(priorityCount, 0, settleLine);
  if (header) lines.unshift(header);
  if (omitted) lines.push(omittedLine(omitted));
  return {
    text: lines.join('\n'),
    ids: selected.flatMap((entry) => (entry.id === undefined ? [] : [entry.id])),
    positions: selected.flatMap((entry) => (entry.position === undefined ? [] : [entry.position])),
  };
}
