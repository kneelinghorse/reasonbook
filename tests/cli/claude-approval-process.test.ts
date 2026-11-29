// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Drives approval hooks and MCP writes through processes with Claude-extension parentage.
// ABOUTME: Proves named words belong to the linked conversation, including the stale and ended cases.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDraftRuntime, readExcerpt } from '../../src/tools/rbook/draft-runtime';
import { harnessLinkPath, harnessSessionHash } from '../../src/tools/rbook/harness-session';
import { profilePath } from '../../src/tools/rbook/operator-profile';
import { RawStdioServer } from '../helpers/raw-stdio-server';
import { seedRbookDb } from '../helpers/seedRbookDb';
import {
  prepareUploadServerSources,
  uploadServerSourceLoader,
} from '../helpers/upload-server-source';

const repo = path.resolve(__dirname, '../..');
const sessionA = 'conversation-a';
const sessionB = 'conversation-b';
const decision =
  'Store project decisions as one JSON file per decision, because diffs stay readable.';
const approval = (kind: string, text: string) => `I approve this ${kind}: ${text}`;

let compiled: string;
let loader: string;
let hookEntry: string;
let engine: string;
let scratch: string;
let project: string;
let dbPath: string;
let env: Record<string, string>;
let servers: RawStdioServer[];

beforeAll(() => {
  compiled = prepareUploadServerSources(repo, ['src/bin.ts', 'src/cli.ts']);
  loader = path.join(compiled, 'bin-loader.cjs');
  hookEntry = path.join(compiled, 'hook.cjs');
  engine = path.join(compiled, 'engine.cjs');
  fs.writeFileSync(loader, uploadServerSourceLoader(compiled));
  // This test measures approval and ownership, which must stay independent of the hook time budget.
  fs.writeFileSync(
    hookEntry,
    `const fs = require('node:fs');
const { runCli } = require(${JSON.stringify(path.join(repo, 'src/cli.ts'))});
runCli(['hook', process.argv[2]], {
  env: process.env,
  cwd: process.cwd(),
  startedAtMs: Date.now() + 60_000,
  readStdin: async () => fs.readFileSync(0, 'utf8'),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
}).then((code) => { process.exitCode = code; }).catch((error) => {
  process.stderr.write(String(error));
  process.exitCode = 1;
});
`
  );
  // One process stands in for the editor's engine. It links its own PID, then owns the real server.
  fs.writeFileSync(
    engine,
    `const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const [loader, bin, hookEntry, linkInput] = process.argv.slice(2);
const link = JSON.parse(linkInput);
if (link) {
  const start = spawnSync(process.execPath, ['--require', loader, hookEntry, 'session-start'], {
    env: { ...process.env, CLAUDE_PID: String(process.pid) },
    input: JSON.stringify({ session_id: link.session, source: 'startup', cwd: process.cwd() }),
    encoding: 'utf8',
    timeout: 45_000,
  });
  if (start.status !== 0 || start.stderr) {
    process.stderr.write(start.stderr || String(start.error));
    process.exit(1);
  }
  const { harnessLinkPath, harnessSessionHash } = require(${JSON.stringify(
    path.join(repo, 'src/tools/rbook/harness-session.ts')
  )});
  const linkPath = harnessLinkPath(process.pid);
  if (link.ageMs) {
    const oldTime = new Date(Date.now() - link.ageMs);
    fs.utimesSync(linkPath, oldTime, oldTime);
  }
  // Exercise the marker independently of SessionEnd, which also drops the approval excerpt.
  if (link.ended) fs.writeFileSync(linkPath.replace(/\\.json$/, '.ended'), harnessSessionHash(link.session));
}
const server = spawn(process.execPath, ['--require', loader, bin, 'serve'], { stdio: 'inherit' });
process.on('SIGTERM', () => server.kill('SIGTERM'));
server.on('error', (error) => { process.stderr.write(String(error)); process.exitCode = 1; });
server.on('exit', (code) => { process.exitCode = code ?? 1; });
`
  );
});

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-approval-process-')));
  project = path.join(scratch, 'project');
  dbPath = seedRbookDb(project, { projectId: 'approval-process' });
  env = {
    HOME: scratch,
    TMPDIR: scratch,
    PATH: process.env.PATH ?? path.dirname(process.execPath),
    RBOOK_CONFIG_DIR: path.join(scratch, 'config'),
    RBOOK_PROJECT_ROOT: project,
    RBOOK_AMBIENT: 'on',
    RBOOK_CHECKPOINT_SYNC: 'off',
    RBOOK_SHARED_SYNC: 'off',
  };
  servers = [];
});

afterEach(async () => {
  try {
    await Promise.all(servers.map((server) => server.close()));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (compiled) fs.rmSync(compiled, { recursive: true, force: true });
});

async function start(
  startId?: string,
  link?: { session: string; ageMs?: number; ended?: boolean }
): Promise<RawStdioServer> {
  const server = new RawStdioServer(
    engine,
    project,
    {
      ...env,
      NODE_OPTIONS: `--require=${JSON.stringify(loader)}`,
      ...(link ? { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' } : {}),
      ...(startId ? { CLAUDE_CODE_SESSION_ID: startId } : {}),
    },
    [loader, path.join(repo, 'src/bin.ts'), hookEntry, JSON.stringify(link ?? null)],
    60_000
  );
  servers.push(server);
  const initialized = await server.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'approval-process-fixture', version: '1.0.0' },
  });
  expect(initialized.protocolVersion).toBe('2025-11-25');
  server.notify('notifications/initialized');
  const linkPath = harnessLinkPath(server.child.pid!, env);
  const linked = fs.existsSync(linkPath)
    ? (JSON.parse(fs.readFileSync(linkPath, 'utf8')) as { hash: string })
    : null;
  expect(linked?.hash ?? null).toBe(link ? harnessSessionHash(link.session) : null);
  return server;
}

function hook(
  server: RawStdioServer,
  session: string,
  event: string,
  input: Record<string, unknown>
): void {
  const ran = spawnSync(process.execPath, ['--require', loader, hookEntry, event], {
    cwd: project,
    env: { ...env, CLAUDE_CODE_ENTRYPOINT: 'claude-vscode', CLAUDE_PID: String(server.child.pid) },
    input: JSON.stringify({ session_id: session, cwd: project, ...input }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(ran.error).toBeUndefined();
  expect(ran).toMatchObject({ status: 0, stderr: '' });
}

function rows(sql: string, ...args: unknown[]): unknown[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
}

function proposeAndAnswer(
  server: RawStdioServer,
  session: string,
  kind = 'decision',
  text = decision
): void {
  const label = kind === 'decision' ? 'Would record' : `Would record (${kind})`;
  hook(server, session, 'stop', { last_assistant_message: `Proposed.\n\n${label}: ${text}` });
  expect(rows('SELECT text, kind, source_session, outcome FROM proposals')).toEqual([
    { text, kind, source_session: harnessSessionHash(session), outcome: 'pending' },
  ]);
  const message = approval(kind, text);
  hook(server, session, 'prompt', { prompt: message });
  const runtime = openDraftRuntime(dbPath, env, { readonly: true });
  expect(runtime).not.toBeNull();
  if (!runtime) throw new Error('The hook did not create its draft runtime');
  try {
    expect(readExcerpt(runtime, harnessSessionHash(session), 1, Date.now())).toMatchObject({
      message,
      reply: 'approval',
      windowSize: 1,
      late: false,
    });
  } finally {
    runtime.close();
  }
}

function record(server: RawStdioServer, content?: string) {
  return server.request('tools/call', {
    name: 'rbook_decisions',
    arguments: { action: 'record', fromDraft: 'P1', projectRoot: project, content },
  });
}

async function capturedOwner(server: RawStdioServer) {
  const result = await server.request('tools/call', {
    name: 'rbook_session',
    arguments: {
      action: 'capture',
      category: 'context',
      content: 'The operator is reviewing a proposed record.',
      projectRoot: project,
    },
  });
  expect(result).toMatchObject({ structuredContent: { success: true } });
  return rows(
    'SELECT owner_key FROM sessions WHERE id = ?',
    result.structuredContent.data.sessionId
  );
}

function expectApprovalRequired(result: unknown) {
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { success: false, error: { code: 'APPROVAL_REQUIRED' } },
  });
  expect(rows('SELECT outcome, approval_mode, record_id FROM proposals')).toEqual([
    { outcome: 'pending', approval_mode: null, record_id: null },
  ]);
}

it.each([
  ['with its original wording', undefined, 'approved'],
  ['with an additional detail', `${decision} Name each file by its decision id.`, 'agent-judged'],
])(
  'records a named approval %s through a linked extension engine',
  async (_case, content, mode) => {
    const server = await start(sessionA, { session: sessionA });
    proposeAndAnswer(server, sessionA);
    expect(await record(server, content)).toMatchObject({ structuredContent: { success: true } });
    expect(
      rows(`SELECT d.decision_text, d.approval_mode, d.approval_draft, d.approval_words, s.owner_key
          FROM strategic_decisions d JOIN sessions s ON s.id = d.author_session_id`)
    ).toEqual([
      {
        decision_text: content ?? decision,
        approval_mode: mode,
        approval_draft: 'P1',
        approval_words: approval('decision', decision),
        owner_key: `ext:${harnessSessionHash(sessionA)}`,
      },
    ]);
  }
);

it.each([
  ['decision', decision],
  ['constraint', 'Keep the draft export on this machine until the review is complete.'],
  ['rule', 'Run the hook tests before changing the draft review workflow.'],
  ['profile', 'Ask before publishing working notes to a shared folder.'],
])('an unlinked engine cannot record a %s even when named words exist', async (kind, text) => {
  const linked = await start(sessionA, { session: sessionA });
  proposeAndAnswer(linked, sessionA, kind, text);
  const standalone = await start();
  const profile = profilePath(env);
  fs.writeFileSync(profile, 'Keep examples concise.\n');
  expectApprovalRequired(await record(standalone));
  expect(rows('SELECT * FROM strategic_decisions')).toEqual([]);
  expect(rows('SELECT * FROM constraints')).toEqual([]);
  expect(rows('SELECT * FROM learnings')).toEqual([]);
  expect(fs.readFileSync(profile, 'utf8')).toBe('Keep examples concise.\n');
  expect(await record(linked)).toMatchObject({ structuredContent: { success: true } });
});

it('a server linked to one conversation cannot use the other conversation’s approval', async () => {
  const first = await start(sessionA, { session: sessionA });
  const second = await start(sessionB, { session: sessionB });
  proposeAndAnswer(second, sessionB);
  expect(await capturedOwner(first)).toEqual([
    { owner_key: `ext:${harnessSessionHash(sessionA)}` },
  ]);
  expectApprovalRequired(await record(first));
  expect(rows('SELECT * FROM strategic_decisions')).toEqual([]);
  expect(await record(second)).toMatchObject({ structuredContent: { success: true } });
});

it.each([
  ['a parent link older than 60 seconds and no startup session id', undefined, { ageMs: 61_000 }],
  ['an ended parent link that matches the startup session id', sessionA, { ended: true }],
])(
  'keeps a process owner with %s and refuses the otherwise valid approval',
  async (_case, startId, state) => {
    const server = await start(startId, { session: sessionA, ...state });
    // Keep the named words usable so refusal cannot be explained by an empty or expired runtime.
    proposeAndAnswer(server, sessionA);
    expectApprovalRequired(await record(server));
    expect(await capturedOwner(server)).toEqual([{ owner_key: expect.stringMatching(/^pid:/) }]);
    expect(rows('SELECT * FROM strategic_decisions')).toEqual([]);
  }
);

it('adopts a fresh parent link even without a startup session id', async () => {
  const server = await start(undefined, { session: sessionA });
  proposeAndAnswer(server, sessionA);
  expect(await capturedOwner(server)).toEqual([
    { owner_key: `ext:${harnessSessionHash(sessionA)}` },
  ]);
  expect(await record(server)).toMatchObject({ structuredContent: { success: true } });
});
