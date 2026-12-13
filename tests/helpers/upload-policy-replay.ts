// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercise local policy changes and scheduled work through real CLI and stdio processes.
// ABOUTME: The same replay drives source under Jest and the installed package in a scratch home.

import assert from 'node:assert/strict';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as wait } from 'timers/promises';
import { promisify } from 'util';
import { CredentialStore } from '../../src/intelligence/credential-store';
import { ProjectGraphRegistry } from '../../src/intelligence/project-graph-registry';
import { RawStdioServer } from './raw-stdio-server';
import { uploadServerSourceLoader } from './upload-server-source';
import {
  configure,
  listenForUploads,
  readValue,
  register,
  seedProject,
  send,
  sync,
  type Project,
} from './upload-policy-loopback';

// Only advance the scheduler's clock on demand. Its actual callback, set of observed
// roots, async jobs, leases and HTTP requests are the ones installed by the server.
function preload(home: string, bin: string) {
  const file = path.join(home, 'preload.cjs');
  fs.writeFileSync(
    file,
    uploadServerSourceLoader(home) +
      `
const deny = require(${JSON.stringify(path.resolve(__dirname, 'network-deny.ts'))});
deny.installNetworkDeny();
process.on('exit', () => { if (deny.takeBlockedAttempts().length) process.exitCode = 91; });
const original = global.setInterval;
global.setInterval = (callback, ms, ...args) => {
  if (ms !== 60000 || !new Error().stack.includes('dashboard-upload-scheduler.'))
    return original(callback, ms, ...args);
  return original(async () => {
    if (!fs.existsSync('tick') && !fs.existsSync('drain')) return;
    if (fs.existsSync('tick')) {
      fs.unlinkSync('tick');
      callback(...args);
    } else fs.unlinkSync('drain');
    const tools = ${JSON.stringify(path.join(path.dirname(bin), 'tools/rbook'))};
    await require(path.join(tools, 'dashboard-upload-scheduler')).__drainDashboardUploads();
    await require(path.join(tools, 'checkpoint-backfill')).__drainCheckpointBackfill();
    fs.writeFileSync('done', '');
  }, 20);
};
`
  );
  return '--require=' + JSON.stringify(file);
}

async function settle(home: string, action: 'tick' | 'drain') {
  const done = path.join(home, 'done');
  fs.rmSync(done, { force: true });
  fs.writeFileSync(path.join(home, action), '');
  const end = Date.now() + 30000;
  while (!fs.existsSync(done)) {
    assert(Date.now() < end, 'Dashboard upload scheduler did not finish its callback');
    await wait(20);
  }
}

function state(graph: ProjectGraphRegistry, p: Project) {
  const upload = graph.readUploadState(p.projectId);
  assert(upload);
  const stamp = readValue(
    path.join(graph.configDirectory, 'project-graph.sqlite'),
    'SELECT upload_recovery_state FROM projects WHERE project_id=?',
    p.projectId
  );
  return { ...upload, stamp };
}

function overdue(
  graph: ProjectGraphRegistry,
  p: Project,
  pauseReason?: 'project-key' | 'deleted' | 'replaced'
) {
  const past = Date.now() - 7200000;
  assert(graph.markUploadOwed(p.projectId, past));
  if (pauseReason) {
    const lease = graph.claimUpload(p.projectId, true, past);
    assert(lease);
    assert(
      graph.finishUpload(
        p.projectId,
        lease,
        { success: false, pauseReason, error: pauseReason },
        past
      )
    );
  }
  const before = state(graph, p);
  assert(before.firstOwedAt && before.latestWriteAt === past);
  assert.equal(before.pauseReason, pauseReason ?? null);
  if (pauseReason === 'project-key') assert(before.nextCheckAt && before.nextCheckAt < Date.now());
  return before;
}

export async function replayUploadIsolation(installed?: string) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upload-policy-')));
  try {
    return await replayInHome(home, installed);
  } finally {
    ProjectGraphRegistry.resetInstance();
    CredentialStore.resetInstance();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function replayInHome(home: string, installed?: string) {
  const bin = installed
    ? path.resolve(installed, 'dist/bin.js')
    : path.resolve(__dirname, '../../src/bin.ts');
  const alpha = seedProject(home, 'alpha');
  const beta = seedProject(home, 'beta');
  const recovery = seedProject(home, 'recovery');
  const fresh = seedProject(home, 'fresh', false);
  const receiver = await listenForUploads(alpha, beta, recovery, fresh);
  let child: RawStdioServer | undefined;
  try {
    const configDir = path.join(home, 'config');
    const env = {
      HOME: home,
      PATH: process.env.PATH ?? path.dirname(process.execPath),
      RBOOK_CONFIG_DIR: configDir,
      RBOOK_PROJECT_ROOT: home,
      RBOOK_DASHBOARD_URL: receiver.url,
      RBOOK_SHARED_SYNC: 'off',
      NODE_OPTIONS: preload(home, bin),
    };

    const apply = async (p: Project, mode: 'off' | 'inherit') => {
      const before = receiver.requests();
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [bin, 'config', 'dashboard-upload', mode, '--project-root', p.root, '--apply'],
        { cwd: home, env, timeout: 30000 }
      );
      assert(stdout.includes(p.root) && stdout.includes(p.projectId));
      assert(stdout.includes('Saved setting: ' + mode));
      assert.equal(receiver.requests(), before, 'applying the setting made a request');
      if (mode === 'off') receiver.blocked.add(p);
      else receiver.blocked.delete(p);
    };

    const start = async (override: Record<string, string> = {}) => {
      child = new RawStdioServer(bin, home, { ...env, ...override }, [], 60000);
      await child.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'isolation', version: '1' },
      });
      child.notify('notifications/initialized');
    };
    const stop = async () => {
      assert.equal(await child!.close(), 0);
      child = undefined;
      receiver.verify();
    };
    const call = async (
      p: Project,
      name: string,
      args: Record<string, unknown> = {},
      refusal?: string
    ) => {
      const wire = await child!.request('tools/call', {
        name,
        arguments: { ...args, projectRoot: p.root },
      });
      const text = wire.content.map((part: { text: string }) => part.text).join('\n') as string;
      const { success, data, error } = wire.structuredContent;
      assert.equal(success, !refusal, name + ' ' + (error?.code ?? 'unexpected success'));
      if (refusal) {
        assert.equal(error.code, refusal);
        assert(text.includes(error.message));
        if (error.suggestion) assert(text.includes(error.suggestion));
      }
      return { text, data };
    };
    const close = async (
      p: Project,
      id: { sessionId: string } | { sprintId: string },
      why: string | null
    ) => {
      const name = 'sessionId' in id ? 'rbook_session' : 'rbook_sprint';
      const { text, data } = await call(p, name, {
        action: 'complete',
        ...id,
        summary: 'Finished local work',
      });
      const receipt = data.dashboardUpload;
      assert.equal(receipt.started, why === null);
      assert.equal(receipt.why, why);
      if (why === 'project-off' || receiver.blocked.has(p))
        assert.equal(receipt.projectPolicy, 'off');
      const lines = text.split('\n').filter((line) => line.includes('Dashboard upload:'));
      assert.equal(lines.length, 1);
      assert(lines[0].includes(why ? 'not started (' + why + ')' : 'started for this close'));
      if (why) {
        assert.equal(receipt.nextAttemptAt, null);
        assert(!lines[0].includes('automatic try'));
      } else await settle(home, 'drain');
    };
    const begin = async (p: Project, content: string) => {
      const {
        data: { sessionId },
      } = await call(p, 'rbook_session', {
        action: 'start',
        type: 'check-in',
        title: 'Local work',
      });
      await call(p, 'rbook_session', {
        action: 'capture',
        category: 'context',
        sessionId,
        content,
      });
      return { sessionId };
    };
    const blockedWork = async (p: Project, sprintId: string) => {
      await call(p, 'rbook_sprint', { action: 'add', sprintId, status: 'Active', title: sprintId });
      const session = await begin(p, p === alpha ? receiver.writtenWhileOff : p.marker);
      await call(p, 'rbook_db', { action: 'backfill' }, 'PROJECT_UPLOAD_OFF');
      await close(p, session, 'project-off');
      await close(p, { sprintId }, 'project-off');
    };
    const offStatus = async (p: Project) => {
      const { text } = await call(p, 'rbook_status');
      assert.equal(text.split('project uploads off').length, 2);
      assert.equal(text.split('Dashboard upload:').length, 2);
    };
    const syncs = (p: Project) => receiver.count(sync + ' ' + p.slug);
    const held = async (
      graph: ProjectGraphRegistry,
      p: Project,
      reason: 'deleted' | 'replaced'
    ) => {
      const before = syncs(p);
      overdue(graph, p, reason);
      await apply(p, 'off');
      await close(p, await begin(p, p.marker), reason);
      await apply(p, 'inherit');
      await close(p, await begin(p, p.marker), reason);
      await call(p, 'rbook_db', { action: 'backfill' }, 'UPLOAD_HELD');
      await settle(home, 'tick');
      assert.equal(state(graph, p).pauseReason, reason);
      assert.equal(syncs(p), before);
    };
    const graph = await configure(configDir, [alpha, beta]);
    await start({ RBOOK_CHECKPOINT_SYNC: 'on' });
    for (const p of [alpha, beta]) {
      await call(p, 'rbook_db', { action: 'backfill' });
      assert.equal(syncs(p), 1);
      assert.equal(state(graph, p).lastOutcome, 'success');
    }
    const saved = overdue(graph, alpha);
    await apply(alpha, 'off');
    for (const phase of ['live', 'restarted']) {
      if (phase === 'restarted') await start();
      await offStatus(alpha);
      const prior = state(graph, beta).generation;
      await call(beta, 'rbook_sprint', {
        action: 'add',
        sprintId: phase,
        status: 'Active',
        title: phase,
      });
      assert(state(graph, beta).generation > prior, 'ordinary B writes must still mark debt');
      await blockedWork(alpha, phase);
      const session = await begin(beta, beta.marker);
      const before = syncs(beta);
      await close(beta, session, null);
      assert.equal(syncs(beta), before + 1);
      await close(beta, { sprintId: phase }, null);
      assert.equal(syncs(beta), before + 2);
      overdue(graph, beta);
      await settle(home, 'tick');
      assert.equal(syncs(beta), before + 3, 'timer paid due B debt');
      assert.equal(state(graph, beta).firstOwedAt, null);
      assert.equal(state(graph, beta).lastOutcome, 'success');
      assert.deepEqual(state(graph, alpha), saved);
      if (phase === 'live') await stop();
    }

    const sent = await call(alpha, 'rbook_message', send);
    assert.equal(sent.data.senderAddress, alpha.address);
    assert.equal(sent.data.messageId, receiver.sendId);
    assert.equal(sent.data.targetProjectId, beta.id);
    assert(sent.text.includes(receiver.sendId));
    const inbox = await call(alpha, 'rbook_message', { action: 'list', tab: 'inbox' });
    assert.equal(inbox.data.messages.length, 1);
    assert.equal(inbox.data.messages[0].id, receiver.inboxId);
    assert.equal(inbox.data.messages[0].senderAddress, beta.address);
    assert(inbox.text.includes('Received it.'));
    assert.equal(receiver.count('POST /api/messages'), 1);
    assert.equal(receiver.count('GET /api/messages'), 1);
    assert.deepEqual(state(graph, alpha), saved);
    await stop();

    const alt = path.join(home, 'other-config');
    const alternate = await configure(alt, [alpha, recovery]);
    const alias = { ...alpha, root: path.join(home, 'alias') };
    fs.symlinkSync(alpha.root, alias.root, 'dir');
    const aliasBefore = overdue(alternate, alpha);
    const paused = overdue(alternate, recovery, 'project-key');
    await apply(recovery, 'off');
    await start({ RBOOK_CONFIG_DIR: alt });
    const beforeAlias = receiver.requests();
    await offStatus(alias);
    await offStatus(recovery);
    await blockedWork(alias, 'aliased');
    await blockedWork(recovery, 'paused');
    await settle(home, 'tick');
    assert.equal(receiver.requests(), beforeAlias + 2, 'only the two status reads');
    assert.deepEqual(state(alternate, alpha), aliasBefore);
    assert.deepEqual(state(alternate, recovery), paused);
    assert.equal(syncs(alpha), 1);
    await apply(recovery, 'inherit');
    await settle(home, 'tick');
    assert.equal(syncs(recovery), 1);
    assert.equal(state(alternate, recovery).pauseReason, null);
    await held(alternate, recovery, 'replaced');
    await stop();

    const main = await configure(configDir, [alpha, beta, fresh]);
    assert.deepEqual(state(main, alpha), saved);
    await start();
    await offStatus(alpha);
    await apply(alpha, 'inherit');
    await settle(home, 'tick');
    assert.equal(syncs(alpha), 2);
    assert.equal(receiver.count('uploadedAfterRestore'), 1);
    const newWork = await begin(alpha, receiver.writtenAfter);
    await close(alpha, newWork, null);
    assert.equal(receiver.count('oldAndNewTogether'), 1);

    const metadata = (key: string) =>
      readValue(fresh.dbPath, 'SELECT value FROM metadata WHERE key=?', key);
    await apply(fresh, 'off');
    const beforeFresh = receiver.requests();
    await close(fresh, await begin(fresh, fresh.marker), 'project-off');
    await call(fresh, 'rbook_message', send, 'SENDER_UNRESOLVABLE');
    await settle(home, 'tick');
    assert.equal(receiver.requests(), beforeFresh);
    assert.equal(metadata('dashboard_registered'), undefined);
    assert.equal(metadata('dashboard_project_id'), undefined);
    assert.equal(state(main, fresh).generation, 0);
    await apply(fresh, 'inherit');
    await close(fresh, await begin(fresh, fresh.marker), null);
    assert.equal(receiver.count(register + ' fresh'), 1);
    assert.equal(syncs(fresh), 1);
    assert.equal(metadata('dashboard_registered'), 'true');
    assert.equal(metadata('dashboard_project_id'), fresh.id);

    await held(main, alpha, 'deleted');
    assert.equal(syncs(alpha), 3);
    await stop();

    const prior = overdue(main, beta);
    await start({ RBOOK_CHECKPOINT_SYNC: 'off' });
    await call(beta, 'rbook_status');
    await close(beta, await begin(beta, beta.marker), 'off');
    await stop();
    assert.deepEqual(state(main, beta), prior);
    assert.equal(syncs(beta), 7);
    return receiver.counts;
  } finally {
    if (child && child.child.exitCode === null && child.child.signalCode === null)
      await child.close('SIGTERM');
    await receiver.close();
  }
}
