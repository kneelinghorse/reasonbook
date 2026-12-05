// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises recall-only prompt hygiene and digest deduplication through the actual CLI and SQLite.
// ABOUTME: Synthetic envelopes preserve harness templates without using operator text.

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runCli } from '../../src/cli';
import type { CliIo } from '../../src/cli/core';
import { recallLaterPrompt } from '../../src/cli/later-prompt-recall';
import { preparePromptRecallContext, preparePromptRecallInput } from '../../src/cli/prompt';
import { harnessPrompt, stripBrowserInstruction } from '../../src/cli/prompt-origin';
import { recallFirstPrompt } from '../../src/tools/rbook/first-prompt-recall';
import { seedRbookDb } from '../helpers/seedRbookDb';

let tmp: string;
let root: string;
let dbPath: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-prompt-input-'));
  root = path.join(tmp, 'project');
  dbPath = seedRbookDb(root, { projectId: 'prompt-input' });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function hook(prompt: string, sessionId = 'original', event = 'prompt'): Promise<string> {
  let stdout = '';
  const io: CliIo = {
    env: { ...process.env, RBOOK_CONFIG_DIR: path.join(tmp, 'config'), CLAUDE_PROJECT_DIR: '' },
    cwd: root,
    readStdin: async () => JSON.stringify({ session_id: sessionId, prompt, source: 'startup' }),
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    startedAtMs: Date.now() + 20_000,
  };
  expect(await runCli(['hook', event, '--format', 'text'], io)).toBe(0);
  return stdout;
}

function seedDecisions(rows: readonly [number, string, number, string][]): void {
  const db = new Database(dbPath);
  try {
    const insert = db.prepare(
      'INSERT INTO strategic_decisions (id,decision_text,created_at,status) VALUES (?,?,?,?)'
    );
    for (const [id, text, ageDays, status] of rows)
      insert.run(id, text, new Date(Date.now() - ageDays * 86_400_000).toISOString(), status);
  } finally {
    db.close();
  }
}

const browserBlock =
  '<browser_instruction># Claude in Chrome browser automation\n\n' +
  'This is an operator example.\ncall tabs_context_mcp to see what tabs are available</browser_instruction>';
const browserCompanion = '<browser tabGroupId="1" tabId="2"></browser>';
const systemReminder =
  '<system-reminder>\nThe user asked you to go on with your last reply. If it is already complete, say so in one line and do nothing more. Otherwise, continue from where you left off.\n</system-reminder>';
const backgroundReminder =
  '<system-reminder>\nAbout the update above only: other background work is still running. Fixture reminder. If all the work they asked for is now done, say so.\n</system-reminder>';
const ideSelection =
  '<ide_selection>The user selected the lines 2 to 7 from /scratch/fixture.ts:\n' +
  'fixture reminder\n\nThis may or may not be related to the current task.</ide_selection>';
const ideFile =
  '<ide_opened_file>The user opened the file /scratch/fixture.ts in the IDE. This may or may not be related to the current task.</ide_opened_file>';

const noticeHead = '<task-notification>\n<task-id>b1</task-id>\n';
const taskFields =
  '<tool-use-id>tool1</tool-use-id>\n<output-file>/scratch/task.out</output-file>\n<status>completed</status>\n';
const noticeEnd = '\n</task-notification>';
const commandNotice = `${noticeHead}${taskFields}<summary>Background command "npm test" completed (exit code 0)</summary>${noticeEnd}`;
const monitorEvent = '<event>Fixture event</event>';
const monitorNotice = `${noticeHead}<summary>Monitor event: "fixture monitor"</summary>\n${monitorEvent}${noticeEnd}`;
const agentNote = '<note>Fixture agent note</note>';
const agentResult = '<result>ok\nsecond line</result>';
const agentUsage =
  '<usage><subagent_tokens>10</subagent_tokens><tool_uses>2</tool_uses><duration_ms>100</duration_ms></usage>';
const agentNotice = `${noticeHead}${taskFields}<summary>Agent "Fixture" finished</summary>\n${agentNote}\n${agentResult}\n${agentUsage}${noticeEnd}`;
const typed = 'Explain transactional database safety receipts';

it('uses the finished agent summary and result while keeping matching archived decisions eligible', async () => {
  const noise = Array.from({ length: 80 }, (_, index) => `fixturemetadata${index}`).join(' ');
  seedDecisions([
    [11, 'Fixturemetadata0 fixturemetadata1 fixturemetadata2', 1, 'active'],
    [12, 'Validate backup signature rollback evidence', 1, 'archived'],
  ]);
  const notice = agentNotice
    .replace(agentNote, `<note>${noise}</note>`)
    .replace(agentResult, '<result>Validate backup signature rollback evidence.</result>');
  const output = await hook(notice);
  expect(output).toContain('d:12 [archived]');
  expect(output).not.toContain('d:11');
});

it.each([browserBlock, backgroundReminder])(
  'keeps operator-authored text that borrows stock wrapper boundaries (%#)',
  (envelope) => {
    const prompt = `${envelope}\n${typed}`;
    expect(preparePromptRecallInput(prompt, null)).toBe(prompt);
  }
);

it('requires the full normalized browser body checksum before stripping instruction and tab', () => {
  const digests = ['c7f6efe18de0776de180442a01d8369d76b00a7f885d359bf1a4fe73e21f6a02'];
  const block =
    '<browser_instruction>Fixture first line\r\nFixture second line</browser_instruction>';
  const urlTab = '<browser tabGroupId="1" tabId="2">https://example.test/page</browser>';
  expect(stripBrowserInstruction(`${block}\r\n${typed}`, digests)).toBe(typed);
  expect(stripBrowserInstruction(`${block}\n${browserCompanion}\n${typed}`, digests)).toBe(typed);
  expect(stripBrowserInstruction(`${block}\n${urlTab}\n${typed}`, digests)).toBe(typed);
  expect(
    stripBrowserInstruction(`${block.replace('second', 'other')}\n${typed}`, digests)
  ).toBeNull();
  expect(preparePromptRecallInput(`${block}\n${typed}`, null)).toBe(`${block}\n${typed}`);
  for (const literal of [
    urlTab.replace('https://example.test/page', 'operator-authored'),
    urlTab.replace('https://example.test/page', 'operator:example'),
    urlTab.replace('https://example.test/page', 'https://'),
  ]) {
    expect(stripBrowserInstruction(`${block}\n${literal}\n${typed}`, digests)).toBe(
      `${literal}\n${typed}`
    );
  }
});

it.each([
  commandNotice.replace(' completed (exit code 0)', ''),
  commandNotice.replace('"npm test"', '"npm test'),
  monitorNotice.replace('"fixture monitor"', '"fixture monitor'),
])('preserves a complete notice wrapper with an incomplete summary (%#)', (notice) => {
  expect(preparePromptRecallInput(notice, '<task-notification>')).toBe(notice);
});

it.each([systemReminder, ideSelection, ideFile, `${systemReminder}\n${ideSelection}`])(
  'retrieves the same operator decision with a complete leading harness block (%#)',
  async (envelope) => {
    seedDecisions([
      [1, 'Fixture reminder', 1, 'active'],
      [2, 'Transactional database safety receipts', 1, 'active'],
      [3, 'Opened scratch fixture', 1, 'active'],
      [4, 'Complete reply continuation', 1, 'active'],
    ]);
    const control = await hook(typed, 'no-injection');
    expect(control).toContain('d:2');
    expect(await hook(`${envelope}\n${typed}`)).toBe(control);
    expect(preparePromptRecallInput(`${envelope}\n${typed}`, null)).toBe(typed);
  }
);

it.each([
  [commandNotice, 'Background command npm test completed'],
  [monitorNotice, 'Monitor event fixture monitor'],
  [
    monitorNotice.replace('Fixture event', 'Fixture event\nsecond line'),
    'Monitor event fixture monitor',
  ],
])(
  'keeps first recall for the next operator prompt after a recognized task notice (%#)',
  async (notice, noticeMatch) => {
    seedDecisions([
      [1, noticeMatch, 1, 'active'],
      [2, 'Transactional database safety receipts', 1, 'active'],
    ]);
    // The control has enough matching keywords to emit if recognition stops working.
    expect(await hook(`${notice}\nUnrecognized suffix`, 'literal-notice')).toContain('d:1');
    expect(await hook(notice)).toBe('');
    // The five-word prompt would be dropped by the later path if the notice used first recall.
    expect(await hook(typed)).toContain('d:2');
  }
);

it.each([
  `\`\`\`xml\n${browserBlock}\n\`\`\`\nPlease explain this example`,
  `> ${systemReminder}\nPlease explain this example`,
  `    ${systemReminder}\nPlease explain this example`,
  '<browser_instruction>First example line\nsecond example line</browser_instruction>\nExplain this example',
  `${browserBlock.replace('call tabs_context_mcp to see what tabs are available', 'last line')}\nExplain this example`,
  '<system-reminder>\nA user-authored reminder.\n</system-reminder>\nExplain this example',
  '<ide_selection>Example content</ide_selection>\nExplain this example',
  `${ideSelection.replace('</ide_selection>', '')}\nExplain this example`,
  '<ide_opened_file>Example content</ide_opened_file>\nExplain this example',
  '<ide_diagnostics>Example content</ide_diagnostics>\nExplain this example',
  `Please explain this literal:\n${browserBlock}`,
  `${browserBlock.replace('</browser_instruction>', '')}\nPlease explain this example`,
  `${browserBlock.replace('>', ' mode="example">')}\nPlease explain this example`,
  `${browserBlock}Also explain this same-line literal`,
  `<browser_instruction>${browserBlock}</browser_instruction>\nPlease explain this example`,
  '<ide_custom>Example content</ide_custom>\nPlease explain this example',
  `${browserCompanion}\nPlease explain this example`,
  `Another Claude session sent a message:\n${browserBlock}\nPlease explain this example`,
  `\`\`\`xml\n${commandNotice}\n\`\`\`\nPlease explain this example`,
  `Please explain this literal:\n${monitorNotice}`,
  `${commandNotice}\nPlease explain this example`,
  commandNotice.replace('</task-notification>', ''),
  commandNotice.replace('Background command ', 'The background command '),
  commandNotice.replace('<status>completed</status>', '<status>running</status>'),
  commandNotice.replace(taskFields, ''),
  monitorNotice.replace('Monitor event: ', 'Monitor event '),
  monitorNotice.replace('<summary>', `${taskFields}<summary>`),
  monitorNotice.replace(`\n${monitorEvent}`, ''),
  monitorNotice.replace(monitorEvent, `${monitorEvent}\n${monitorEvent}`),
  monitorNotice.replace('<event>', '<event source="example">'),
  monitorNotice.replace(monitorEvent, `<event>\nFixture event\n</event>`),
  agentNotice,
  `${noticeHead}<summary>Agent ping</summary>${noticeEnd}`,
])('keeps a quoted, malformed, or unrecognized prompt in the recall query (%#)', (prompt) => {
  expect(preparePromptRecallInput(prompt, harnessPrompt(prompt))).toBe(prompt.trim());
});

it('the alternate arm queries summary and result only for complete finished-agent notices', () => {
  const alternate = (raw: string) =>
    preparePromptRecallInput(raw, harnessPrompt(raw), 'summary-result');
  expect(alternate(agentNotice)).toBe('Agent "Fixture" finished\nok\nsecond line');
  expect(alternate(agentNotice.replace('>ok', '><config>ok</config>'))).toBe(
    'Agent "Fixture" finished\n<config>ok</config>\nsecond line'
  );
  for (const literal of [
    agentNotice.replace('finished', 'failed'),
    agentNotice.replace('</result>', ''),
    agentNotice.replace(`\n${agentNote}`, ''),
    agentNotice.replace(`\n${agentUsage}`, ''),
    agentNotice.replace(`${agentNote}\n${agentResult}`, `${agentResult}\n${agentNote}`),
    agentNotice.replace(agentResult, `${agentResult}\n${agentResult}`),
    agentNotice.replace('<result>ok', '<result><result>ok'),
    agentNotice.replace(agentUsage, `${agentUsage}\n${agentUsage}`),
    agentNotice.replace('<tool_uses>2', '<tool_uses>two'),
    `${agentNotice}\nPlease quote this notice`,
  ])
    expect(alternate(literal)).toBe(literal);
});

it('first recall skips decisions the startup digest delivered and retrieves older matches', async () => {
  seedDecisions([
    [1, 'Transactional database safety receipts', 1, 'active'],
    [2, 'Transactional database safety receipts', 8, 'active'],
  ]);
  const digest = await hook('', 'original', 'session-start');
  expect(digest).toContain('d:1');
  expect(digest).not.toContain('d:2');
  const first = await hook(typed);
  expect(first).toContain('d:2');
  expect(first).not.toContain('d:1');
  expect(await hook(typed, 'without-digest')).toContain('d:1');
});

it('filters archived rows ahead of the caps only when the hook requests it', () => {
  const file = path.join(tmp, 'legacy.sqlite');
  const db = new Database(file);
  const query = 'Transactional database safety';
  const nowMs = Date.now();
  try {
    db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT);
      INSERT INTO metadata VALUES('project_id','local');
      CREATE TABLE strategic_decisions(id INTEGER PRIMARY KEY,decision_text TEXT,created_at TEXT,status TEXT);
      CREATE TABLE sprints(id TEXT PRIMARY KEY,status TEXT,end_date TEXT);
      CREATE VIRTUAL TABLE decisions_fts USING fts5(decision_text,content='strategic_decisions',content_rowid='id');`);
    const insert = db.prepare('INSERT INTO strategic_decisions VALUES(?,?,?,?)');
    const createdAt = new Date(nowMs).toISOString();
    for (let id = 1; id <= 26; id++) insert.run(id, query, createdAt, 'archived');
    insert.run(27, `${query} legacy choice`, createdAt, null);
    insert.run(28, `${query} active choice`, createdAt, 'active');
    db.exec("INSERT INTO decisions_fts(decisions_fts) VALUES('rebuild')");
  } finally {
    db.close();
  }
  const directFirst = recallFirstPrompt(file, query);
  const directLater = recallLaterPrompt(file, query, []);
  expect(directFirst.items.map((item) => item.id)).toEqual([1, 2, 3, 4, 5]);
  expect(directLater.items.map((item) => item.id)).toEqual([1, 2, 3]);
  for (const first of [true, false]) {
    const render = preparePromptRecallContext(
      file,
      `Please explain our ${query} choices`,
      first,
      [],
      300,
      {
        excludeArchived: true,
        nowMs,
      }
    );
    expect(render?.returnedIds.slice().sort()).toEqual(['d:27', 'd:28']);
  }
});
