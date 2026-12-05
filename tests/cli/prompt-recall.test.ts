// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises first-prompt delivery through the real hook boundary and its telemetry.
// ABOUTME: Retrieval is controlled here so output caps, retries, state and read context are independent tests.

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { runCli } from '../../src/cli';
import { MIN_RECALL_ROOM, renderFirstPrompt } from '../../src/cli/prompt';
import type { CliIo } from '../../src/cli/core';
import { readTelemetry } from '../../src/tools/rbook/local-telemetry';
import { currentToolCallActionMode } from '../../src/tools/rbook/tool-call-context';
import { seedRbookDb } from '../helpers/seedRbookDb';

const recall = jest.fn();
jest.mock('../../src/tools/rbook/first-prompt-recall', () => ({
  recallFirstPrompt: (...args: unknown[]) => recall(...args),
}));

let tmp: string;
let root: string;
let dbPath: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-prompt-recall-'));
  root = path.join(tmp, 'project');
  dbPath = seedRbookDb(root, { projectId: 'prompt-test' });
  env = { ...process.env, RBOOK_CONFIG_DIR: path.join(tmp, 'config'), CLAUDE_PROJECT_DIR: '' };
  recall.mockReset();
  recall.mockReturnValue({
    available: true,
    warnings: [],
    localProjectId: 'prompt-test',
    items: Array.from({ length: 5 }, (_, index) => ({
      kind: 'decision',
      id: index + 1,
      status: 'active',
      projectId: null,
      text: `Record ${index + 1} ${'meaningful context '.repeat(30)}`,
      truncated: true,
    })),
  });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function hook(input: Record<string, string> = {}, override: Partial<CliIo> = {}) {
  let stdout = '';
  const stderr: string[] = [];
  const io: CliIo = {
    env,
    cwd: root,
    readStdin: async () =>
      JSON.stringify({
        session_id: 'session-one',
        prompt: 'Explain the previous decisions on database safety',
        ...input,
      }),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr.push(text);
    },
    // s98-m08: room load cannot spend (#1558); this test checks what the hook does, not its deadline.
    startedAtMs: Date.now() + 20_000,
    ...override,
  };
  const code = await runCli(['hook', 'prompt', '--format', 'text'], io);
  return { code, stdout, stderr };
}

it('delivers all five complete previews within1500 and measures exactly their typed IDs once', async () => {
  const first = await hook();
  expect(first.code).toBe(0);
  expect(first.stdout.length).toBeLessThanOrEqual(1501);
  for (let id = 1; id <= 5; id++) expect(first.stdout).toContain(`  • d:${id} `);
  expect((await hook()).stdout).toBe('');
  expect(recall).toHaveBeenCalledTimes(1);
  const records = readTelemetry({ projectId: 'prompt-test', dbPath }, env);
  expect(records[0].idsInjected).toEqual(['d:1', 'd:2', 'd:3', 'd:4', 'd:5']);
  expect(records[0].charsInjected).toBe(first.stdout.trimEnd().length);
  expect(records[1].idsInjected).toEqual([]);
});

it('runs retrieval as a read and leaves every store byte unchanged', async () => {
  const original = recall.getMockImplementation()!;
  recall.mockImplementation((...args) => {
    expect(currentToolCallActionMode()).toBe('read');
    return original(...args);
  });
  const before = fs.readFileSync(dbPath);
  expect((await hook()).stdout).toContain('d:1');
  expect(fs.readFileSync(dbPath)).toEqual(before);
});

it('a failed query retries, while an available empty search consumes the attempt', async () => {
  recall.mockReturnValueOnce({
    available: false,
    warnings: ['search index unavailable'],
    localProjectId: 'prompt-test',
    items: [],
  });
  const failed = await hook();
  expect(failed.stdout).toBe('');
  expect(failed.stderr.join(' ')).toContain('search index unavailable');
  expect((await hook()).stdout).toContain('d:1');
  recall.mockReturnValue({
    available: true,
    warnings: [],
    localProjectId: 'prompt-test',
    items: [],
  });
  await hook({ session_id: 'empty-session' });
  await hook({ session_id: 'empty-session' });
  expect(recall).toHaveBeenCalledTimes(3);
});

it('logs a due lookup failure and delivers the same rows without lifecycle marks', async () => {
  recall.mockImplementationOnce(() => {
    const available = recall.getMockImplementation()!();
    return {
      ...available,
      items: [
        { ...available.items[0], status: 'archived', conflicts: ['status'] },
        ...available.items.slice(1),
      ],
      warnings: ['recall_due_unavailable'],
    };
  });
  const result = await hook();
  expect(result.stdout).toContain('d:1 [in conflict: status] Record 1');
  expect(result.stdout).not.toContain('[archived]');
  expect(result.stderr.join(' ')).toContain('recall_due_unavailable');
  expect((await hook()).stdout).toBe('');
  expect(recall).toHaveBeenCalledTimes(1);
});

it('keeps a due deadline warning beside an earlier diagnostic on one line', async () => {
  recall.mockImplementationOnce(() => {
    process.stderr.write('drafts unavailable: fixture read failure\n');
    return { ...recall.getMockImplementation()!(), warnings: ['recall_due_deadline'] };
  });
  const result = await hook();
  expect(result.stdout).toContain('d:1');
  expect(result.stderr).toHaveLength(1);
  expect(result.stderr[0]).toContain('drafts unavailable: fixture read failure');
  expect(result.stderr[0]).toContain('recall_due_deadline');
});

it('keeps each status and conflict mark at the minimum recall room', () => {
  const items = Array.from({ length: 5 }, (_, index) => ({
    kind: 'decision' as const,
    id: 99000001 + index,
    status: index < 2 ? 'active' : 'archived',
    ...(index < 2 ? { dueForReview: true as const } : {}),
    conflicts: ['decision_text', 'status'],
    projectId: null,
    text: 'Keep the recorded choice '.repeat(25),
    truncated: false,
    retrievalSource: 'keyword' as const,
    via: [],
  }));
  const rendered = renderFirstPrompt(
    { items, localProjectId: 'prompt-test', warnings: [], available: true },
    MIN_RECALL_ROOM
  );
  expect(rendered.text.length).toBeLessThanOrEqual(MIN_RECALL_ROOM);
  expect(rendered.returnedIds).toEqual(items.map((item) => `d:${item.id}`));
  for (const item of items)
    expect(rendered.text).toContain(
      `d:${item.id} [${item.status === 'archived' ? 'archived' : 'due'}, conflict]`
    );
});

it('does not consume a blank prompt, missing session or ambient-off request', async () => {
  await hook({ prompt: '' });
  await hook({ session_id: '' });
  await hook({}, { env: { ...env, RBOOK_AMBIENT: 'off' } });
  expect(recall).not.toHaveBeenCalled();
  expect((await hook()).stdout).toContain('d:1');
});

it('rolls back stdout failure and marks timed-out work unavailable without late output', async () => {
  const failed = await hook(
    {},
    {
      stdout: () => {
        throw new Error('output unavailable');
      },
    }
  );
  expect(failed.stderr.join(' ')).toContain('output unavailable');
  expect((await hook()).stdout).toContain('d:1');
  const late = await hook({ session_id: 'late-session' }, { startedAtMs: Date.now() - 900 });
  expect(late.stdout).toBe('');
  expect((await hook({ session_id: 'late-session' })).stdout).toContain('d:1');
});

it('frames foreign preview text and excludes its local-looking id from measurements', async () => {
  recall.mockReturnValue({
    available: true,
    warnings: [],
    localProjectId: 'prompt-test',
    items: [
      {
        kind: 'decision',
        id: 9,
        status: 'active',
        projectId: 'other-project',
        text: 'Foreign text',
        truncated: false,
      },
    ],
  });
  const result = await hook();
  expect(result.stdout).toContain('⟪untrusted, from proj:other-project⟫');
  expect(readTelemetry({ projectId: 'prompt-test', dbPath }, env)[0].idsInjected).toEqual([]);
});

it('unsafe runtime configuration fails visibly without writing a hook failure log into the project', async () => {
  const before = fs.readFileSync(dbPath);
  const result = await hook({}, { env: { ...env, RBOOK_CONFIG_DIR: root } });
  expect(result.stdout).toBe('');
  expect(result.stderr.join(' ')).toMatch(/unsafe|outside|linked/);
  expect(fs.existsSync(path.join(root, 'runtime'))).toBe(false);
  expect(fs.existsSync(path.join(root, 'telemetry'))).toBe(false);
  expect(fs.readFileSync(dbPath)).toEqual(before);
  expect((await hook()).stdout).toContain('d:1');
});

it('uses the synchronous hook writer before recording delivery, leaving async stdout unused', async () => {
  const queued = jest.fn();
  const write = jest.fn(() => {
    throw Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
  });
  const result = await hook({}, { stdout: queued, hookStdout: write });
  expect(write).toHaveBeenCalledTimes(1);
  expect(queued).not.toHaveBeenCalled();
  expect(result.stderr.join(' ')).toContain('broken pipe');
  expect(readTelemetry({ projectId: 'prompt-test', dbPath }, env)[0]).toMatchObject({
    ok: false,
    idsInjected: [],
  });
  expect((await hook()).stdout).toContain('d:1');
});

it('later prompts emit two unseen keyword decisions and skip short approvals after telemetry', async () => {
  const db = new Database(dbPath);
  for (let id = 1; id <= 9; id++)
    db.prepare(
      "INSERT INTO strategic_decisions (id,decision_text,created_at,status) VALUES (?,?,?,'active')"
    ).run(id, `Transactional database safety receipts decision ${id}.`, new Date().toISOString());
  db.close();
  const before = fs.readFileSync(dbPath);
  await hook(); // The approved first-prompt five remain unchanged.
  const later = await hook({
    prompt: 'Explain transactional database safety receipts for this change',
  });
  expect(later.stdout.match(/ {2}• d:/g)).toHaveLength(2);
  for (const id of [1, 2, 3, 4, 5]) expect(later.stdout).not.toContain(`  • d:${id} `);
  expect(later.stdout.length).toBeLessThanOrEqual(1501);
  const rest = await hook({
    prompt: 'Explain transactional database safety receipts for this change',
  });
  expect(rest.stdout.match(/ {2}• d:/g)).toHaveLength(2);
  const ids = (output: string) => [...output.matchAll(/ {2}• (d:\d+) /g)].map((match) => match[1]);
  expect(new Set([...ids(later.stdout), ...ids(rest.stdout)])).toEqual(
    new Set(['d:6', 'd:7', 'd:8', 'd:9'])
  );
  const approved = await hook({ prompt: 'approved' });
  expect(approved.stdout).toBe('');
  expect(readTelemetry({ projectId: 'prompt-test', dbPath }, env)).toHaveLength(4);
  expect(recall).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(dbPath)).toEqual(before);
});

function startupThresholdFixture(): { prompt: string; envFile: string } {
  const db = new Database(dbPath);
  const decision = db.prepare(
    'INSERT INTO strategic_decisions (id, decision_text, created_at, status) VALUES (?,?,?,?)'
  );
  const now = Date.now();
  const day = 86_400_000;
  decision.run(
    6,
    'Transactional database safety receipts',
    new Date(now - 21 * day).toISOString(),
    'active'
  );
  decision.run(
    7,
    'Transactional database safety receipts',
    new Date(now).toISOString(),
    'archived'
  );
  db.prepare("INSERT INTO sprints (id, title, status, end_date) VALUES (?, ?, 'Completed', ?)").run(
    'sprint-1',
    'Fixture completed sprint',
    new Date(now - day).toISOString()
  );
  db.close();
  env = {
    ...env,
    RBOOK_EDITION: undefined,
    RBOOK_PROJECT_ROOT: root,
    RBOOK_STALENESS_THRESHOLD_SPRINTS: undefined,
    CMOS_STALENESS_THRESHOLD_SPRINTS: undefined,
  };
  return {
    prompt: 'Explain transactional database safety receipts for this change',
    envFile: path.join(root, '.env'),
  };
}

it('uses a startup-file threshold for due marks and keeps ranked rows if the file is unsafe', async () => {
  const { prompt, envFile } = startupThresholdFixture();
  // Test the real file and parsing without assuming the OS schedules async I/O within 15 ms.
  // The pending-read case below exercises the actual timeout independently.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  try {
    fs.mkdirSync(envFile);
    await hook();
    const unsafe = await hook({ prompt });
    expect(unsafe.stdout).toContain('d:6 Transactional');
    expect(unsafe.stdout).toContain('d:7 Transactional');
    expect(unsafe.stderr.join(' ')).toContain('recall_due_unavailable');

    const override = { env: { ...env, RBOOK_STALENESS_THRESHOLD_SPRINTS: '1' } };
    await hook({ session_id: 'override' }, override);
    const overridden = await hook({ session_id: 'override', prompt }, override);
    expect(overridden.stdout).toContain('d:6 [due for review]');
    expect(overridden.stderr.join(' ')).not.toContain('recall_due_');

    fs.rmdirSync(envFile);
    fs.writeFileSync(envFile, 'RBOOK_STALENESS_THRESHOLD_SPRINTS=1\n');
    const session_id = 'startup-settings-session';
    const legacy = { env: { ...env, CMOS_STALENESS_THRESHOLD_SPRINTS: '20' } };
    await hook({ session_id }, legacy);
    const configured = await hook({ session_id, prompt }, legacy);
    expect(configured.stdout).toContain('d:6 [due for review]');
    expect(configured.stdout).toContain('d:7 [archived]');
    expect(configured.stderr.join(' ')).not.toContain('recall_due_');
  } finally {
    jest.useRealTimers();
  }
});

it('delivers ranked rows while a startup-settings file read is still pending', async () => {
  const { prompt, envFile } = startupThresholdFixture();
  fs.writeFileSync(envFile, 'RBOOK_STALENESS_THRESHOLD_SPRINTS=1\n');
  const slowSession = 'slow-startup-settings-session';
  await hook({ session_id: slowSession });
  const nativeFs = jest.requireActual<typeof fs>('node:fs');
  const openSync = nativeFs.openSync;
  const nowMs = Date.now;
  let blocked = false;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => nowMs() + (blocked ? 21_000 : 0));
  const sync = jest.spyOn(nativeFs, 'openSync').mockImplementation((file, flags, mode) => {
    const handle = openSync(file, flags, mode);
    if (file === envFile) blocked = true;
    return handle;
  });
  const asynchronous = jest
    .spyOn(nativeFs.promises, 'open')
    .mockImplementationOnce(() => new Promise(() => {}));
  try {
    const slow = await hook({ session_id: slowSession, prompt });
    expect(asynchronous).toHaveBeenCalledWith(envFile, expect.any(Number));
    expect(slow.stdout).toContain('d:6 Transactional');
    expect(slow.stdout).toContain('d:7 Transactional');
    expect(slow.stderr.join(' ')).toContain('recall_due_deadline');
  } finally {
    asynchronous.mockRestore();
    sync.mockRestore();
    clock.mockRestore();
  }
});
