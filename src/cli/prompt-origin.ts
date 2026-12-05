// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Recognizes prompts the harness sends itself, which do not bind a draft.
// ABOUTME: Recall can also remove complete leading context blocks and quiet known task notices.

import { createHash } from 'node:crypto';
import { scheduledPrompt } from './transcript-scan';

/**
 * WHY (learning #481, decision #1511). Claude Code runs the prompt hook for prompts it sends
 * itself, and passes the hook only their text: 2.1.301's hook input carries no origin, and the hook
 * runs before the prompt is written to the transcript. Such a prompt is no answer from the
 * operator, so it binds no draft, and the shown drafts wait for the operator's next message.
 * THE PREDICATE, published before the first edit
 * (rbook/research/2026-10-s97-probes/s97-m12-prompt-origin.json):
 *   - the trimmed text opens with one of HARNESS_OPENINGS (a task notification, another session's
 *     message, a compaction summary, an item Codex injects, an SDK host's polled event), or has
 *     the shape of a declared event (its kind, then an ISO time, on the first two lines); or
 *   - the transcript's recent part holds a ScheduleWakeup or CronCreate call whose prompt is this
 *     text: a scheduled wakeup, which has no opening of its own.
 * FALSE NEGATIVES, NAMED. A wakeup scheduled further back than the transcript tail read, an
 * autonomous loop's wakeup (its prompt is resolved when it fires), a cloud session's notice from
 * another session (its raw text, not seen here), and a harness prompt in a form not seen yet, read
 * as the operator's. FALSE POSITIVES, NAMED: an operator who types a recognized harness opening
 * or a scheduled prompt's exact text binds nothing with it, and answers again.
 */
const HARNESS_OPENINGS = [
  '<task-notification>',
  'Another Claude session sent a message:',
  '<cross-session-message',
  'This session is being continued from a previous conversation',
  '<environment_context>',
  '<external_codex_apps_open_page>',
  '<recommended_plugins>',
  '# AGENTS.md instructions for',
  '<event kind="',
  '[Browser disconnected:',
] as const;

/** A declared event's plain form: its kind, then its ISO time, on the first two lines. */
const DECLARED_EVENT = /^[a-z][a-z0-9_.-]*\n\d{4}-\d{2}-\d{2}T/;

/** What sent the prompt: null for the operator, else the kind of message the harness sent. */
export function harnessPrompt(prompt: string, transcriptPath?: string): string | null {
  const text = prompt.trim();
  const opening = HARNESS_OPENINGS.find((marker) => text.startsWith(marker));
  if (opening) return opening;
  if (DECLARED_EVENT.test(text)) return 'event';
  return transcriptPath && scheduledPrompt(transcriptPath, text) ? 'scheduled' : null;
}

export type AgentNoticeQuery = 'original' | 'summary-result';

// Fingerprints of the complete stock deferred-tools and plain Chrome instructions. Operator
// examples can quote the vendor's heading and footer, so those markers alone do not identify it.
const BROWSER_INSTRUCTION_DIGESTS = [
  'e2f9e7f17ce6231d03b2205a9a202d2922b112598f004432b80a140e07c4a4cf',
  '496693f4efadf609a9f17ed5a59a3f6382cc92b7eef9eae17b50355401f8480b',
] as const;
const BROWSER_INSTRUCTION = /^<browser_instruction>([\s\S]+?)<\/browser_instruction>(?:\r?\n|$)/;
const BROWSER_TAB =
  /^<browser tabGroupId="[^":<>\s]{1,256}" tabId="\d{1,16}">([^<>\s]{0,2048})<\/browser>(?:\r?\n|$)/;
const IDE_SELECTION =
  /^<ide_selection>The user selected the lines \d+ to \d+ from [^<\r\n]+:\r?\n(?:(?!<\/?ide_selection>)[\s\S])+?\r?\n\r?\nThis may or may not be related to the current task\.<\/ide_selection>(?:\r?\n|$)/;
const IDE_OPENED_FILE =
  /^<ide_opened_file>The user opened the file [^<\r\n]+ in the IDE\. This may or may not be related to the current task\.<\/ide_opened_file>(?:\r?\n|$)/;
const SYSTEM_REMINDER = /^<system-reminder>\r?\n([^<\r\n]+)\r?\n<\/system-reminder>(?:\r?\n|$)/;
const BACKGROUND_REMINDER_DIGEST =
  'c5db93f0b8eacd2097bf08cf4a14670ab7aa65e6672daf18c496cca167d9ee11';
const CONTINUATION_REMINDER =
  'The user asked you to go on with your last reply. If it is already complete, say so in one line and do nothing more. Otherwise, continue from where you left off.';

function bodyDigest(body: string): string {
  return createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex');
}

/** Remove a complete instruction matching the supplied stock body fingerprints and its optional tab. */
export function stripBrowserInstruction(text: string, digests: readonly string[]): string | null {
  const block = BROWSER_INSTRUCTION.exec(text);
  if (!block || !digests.includes(bodyDigest(block[1]))) return null;
  const rest = text.slice(block[0].length);
  const tab = BROWSER_TAB.exec(rest);
  if (!tab) return rest;
  const url = tab[1];
  if (url === '' || url === 'about:blank') return rest.slice(tab[0].length);
  return /^(?:https?|file|chrome(?:-extension)?):\/\//.test(url) && URL.canParse(url)
    ? rest.slice(tab[0].length)
    : rest;
}

// Parse the shared prefix and the terminal wrapper first. Then require each notice's own field
// sequence after the summary: nothing for commands, event for monitors, note/result/usage for agents.
const TASK_NOTIFICATION =
  /^<task-notification>\r?\n<task-id>[^<>\r\n]+<\/task-id>\r?\n(?:<tool-use-id>[^<>\r\n]+<\/tool-use-id>\r?\n<output-file>[^<>\r\n]+<\/output-file>\r?\n<status>(?<status>[^<>\r\n]+)<\/status>\r?\n)?<summary>(?<summary>[^<>\r\n]+)<\/summary>\r?\n(?<details>[\s\S]*)<\/task-notification>$/;
const MONITOR_DETAILS = /^<event>[^<>\r\n](?:[^<>]*[^<>\r\n])?<\/event>\r?\n$/;
const FINISHED_AGENT_DETAILS =
  /^<note>[^<>\r\n]+<\/note>\r?\n<result>((?![\r\n])(?:(?!<\/?result>)[\s\S])*?[^\r\n])<\/result>\r?\n<usage><subagent_tokens>\d+<\/subagent_tokens><tool_uses>\d+<\/tool_uses><duration_ms>\d+<\/duration_ms><\/usage>\r?\n$/;
const COMMAND_SUMMARY = /^Background command "[^\r\n]+" completed \(exit code -?\d+\)$/;
const MONITOR_SUMMARY = /^Monitor event: "[^\r\n]+"$/;

/** The recall query only; draft binding continues to use the original message and origin. */
export function preparePromptRecallInput(
  rawPrompt: string,
  origin: string | null,
  agentNoticeQuery: AgentNoticeQuery = 'original'
): string | null {
  // Keep leading indentation for recognition so indented code remains operator text.
  let text = rawPrompt.trimEnd();
  if (origin === '<task-notification>') {
    const notice = TASK_NOTIFICATION.exec(text)?.groups;
    if (notice) {
      const { status, summary, details } = notice;
      if (status === 'completed' && !details && COMMAND_SUMMARY.test(summary)) return null;
      if (status === undefined && MONITOR_SUMMARY.test(summary) && MONITOR_DETAILS.test(details))
        return null;
      if (
        agentNoticeQuery === 'summary-result' &&
        status === 'completed' &&
        /^Agent "[^"\r\n]+" finished$/.test(summary)
      ) {
        const result = FINISHED_AGENT_DETAILS.exec(details)?.[1];
        if (result !== undefined) return `${summary}\n${result}`.trim();
      }
    }
  }
  while (origin === null) {
    const afterBrowser = stripBrowserInstruction(text, BROWSER_INSTRUCTION_DIGESTS);
    if (afterBrowser !== null) {
      text = afterBrowser;
      continue;
    }
    const reminder = SYSTEM_REMINDER.exec(text);
    if (
      reminder &&
      (reminder[1] === CONTINUATION_REMINDER ||
        bodyDigest(reminder[1]) === BACKGROUND_REMINDER_DIGEST)
    ) {
      text = text.slice(reminder[0].length);
      continue;
    }
    const block = IDE_SELECTION.exec(text) ?? IDE_OPENED_FILE.exec(text);
    if (!block) break;
    text = text.slice(block[0].length);
  }
  return text.trim() || null;
}
