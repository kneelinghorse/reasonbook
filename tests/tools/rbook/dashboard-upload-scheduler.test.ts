// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The upload timer stays detached from initiating requests and never keeps a server alive.
// ABOUTME: Kill-switch/review sessions neither mark debt nor schedule background network work.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { seedRbookDb } from '../../helpers/seedRbookDb';
import { jest } from '@jest/globals';
jest.mock('../../../src/tools/rbook/checkpoint-backfill', () => ({
  triggerCheckpointBackfill: jest.fn(async () => {}),
  whyCloseUploadsNothing: jest.fn(async () => null),
}));
import * as upload from '../../../src/tools/rbook/dashboard-upload';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { closeUploadReceipt } from '../../../src/tools/rbook/dashboard-upload-receipt';
import { readUploadNotice } from '../../../src/tools/rbook/dashboard-upload-notice';
import { UPLOAD_MARKER, UPLOAD_OFF_BYTES } from '../../../src/tools/rbook/dashboard-upload-policy';
import { triggerCheckpointBackfill } from '../../../src/tools/rbook/checkpoint-backfill';
import { currentCodexRequest, withCodexRequest } from '../../../src/codex-request-context';
import {
  observeDashboardUploadProject,
  markDashboardUploadOwed,
  readDashboardUploadStatus,
  __resetDashboardUploadScheduler,
  __drainDashboardUploads,
} from '../../../src/tools/rbook/dashboard-upload-scheduler';
import {
  captureToolCall,
  currentToolCallActionMode,
  recordStoreWrite,
  currentWrittenStores,
} from '../../../src/tools/rbook/tool-call-context';

const trigger = jest.mocked(triggerCheckpointBackfill);
const original = { sync: process.env.RBOOK_CHECKPOINT_SYNC, role: process.env.RBOOK_AGENT_ROLE };
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-scheduled-'));
  seedRbookDb(root);
  jest.useFakeTimers();
  process.env.RBOOK_CHECKPOINT_SYNC = 'on';
  delete process.env.RBOOK_AGENT_ROLE;
  trigger.mockClear();
});
afterEach(async () => {
  await __resetDashboardUploadScheduler();
  ProjectGraphRegistry.resetInstance();
  jest.restoreAllMocks();
  jest.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
  if (original.sync === undefined) delete process.env.RBOOK_CHECKPOINT_SYNC;
  else process.env.RBOOK_CHECKPOINT_SYNC = original.sync;
  if (original.role === undefined) delete process.env.RBOOK_AGENT_ROLE;
  else process.env.RBOOK_AGENT_ROLE = original.role;
});

it.each(['symlink', 'replaced during lookup', 'guarded replacement'])(
  'unsafe source (%s) cannot disclose the prior project’s history or authorize a close upload',
  async (scenario) => {
    const graph = await ProjectGraphRegistry.create({ configDir: path.join(root, 'config') });
    const id = 'test-project';
    graph.register({ project_id: id, store_path: root, name: 'Test project' });
    graph.updateLastSynced(id, Date.now() - 60_000);
    graph.finishUpload(id, graph.claimUpload(id, true)!, {
      success: false,
      pauseReason: 'deleted',
    });
    const file = path.join(root, 'rbook/db/rbook.sqlite');
    if (scenario === 'symlink') {
      fs.renameSync(file, file + '.old');
      fs.symlinkSync(file + '.old', file);
    } else {
      if (scenario === 'guarded replacement')
        fs.mkdirSync(path.join(root, '.rbook-migration.lock'));
      jest.spyOn(ProjectGraphRegistry, 'create').mockImplementationOnce(async () => {
        fs.renameSync(file, file + '.old');
        seedRbookDb(root, { projectId: 'other' });
        return graph;
      });
    }
    const start = jest.fn();
    expect(await closeUploadReceipt(root, start)).toMatchObject({
      started: false,
      why: 'unavailable',
      projectPolicy: 'unavailable',
      paused: null,
      lastSuccessAt: null,
    });
    expect(start).not.toHaveBeenCalled();
    expect(await readDashboardUploadStatus(root)).not.toMatch(/last success|reason deleted/);
  }
);

it.each([
  ['archived', 'deleted'],
  ['active', 'replaced'],
] as const)(
  'a reused folder with an %s prior ID still reports the live %s hold',
  async (prior, hold) => {
    const configDir = path.join(root, 'config');
    const graph = await ProjectGraphRegistry.create({ configDir });
    const old = randomUUID();
    const live = randomUUID();
    seedRbookDb(root, { projectId: old });
    expect(graph.touchOrRegisterFromStore(root)?.project_id).toBe(old);
    if (prior === 'archived') graph.archive(old);
    seedRbookDb(root, { projectId: live });
    expect(graph.touchOrRegisterFromStore(root)?.project_id).toBe(live);
    const last = Date.now() - 60_000;
    graph.updateLastSynced(live, last);
    graph.finishUpload(live, graph.claimUpload(live, true)!, { success: false, pauseReason: hold });
    const start = jest.fn();
    for (const policy of ['inherit', 'off']) {
      if (policy === 'off')
        fs.writeFileSync(path.join(root, 'rbook/db', UPLOAD_MARKER), UPLOAD_OFF_BYTES);
      const notice = readUploadNotice(root, { env: { RBOOK_CONFIG_DIR: configDir } });
      expect(notice?.state?.pauseReason).toBe(hold);
      expect(notice?.text).toContain('project uploads ' + policy);
      const status = await readDashboardUploadStatus(root);
      const receipt = await closeUploadReceipt(root, start);
      expect({ status, receipt }).toMatchObject({
        status: notice?.text,
        receipt: {
          started: false,
          why: hold,
          paused: { reason: hold },
          lastSuccessAt: new Date(last).toISOString(),
          nextAttemptAt: null,
          ...(policy === 'off' ? { projectPolicy: 'off' } : {}),
        },
      });
    }
    expect(start).not.toHaveBeenCalled();
  }
);

it('a foreign database without metadata or a registration has no history to look up', async () => {
  const configDir = path.join(root, 'config');
  await ProjectGraphRegistry.create({ configDir });
  const db = new Database(path.join(root, 'rbook/db/rbook.sqlite'));
  db.exec('DROP TABLE metadata');
  db.close();
  const policy = 'Dashboard upload: project uploads inherit.';
  expect(await readDashboardUploadStatus(root)).toBe(policy);
  expect(readUploadNotice(root, { env: { RBOOK_CONFIG_DIR: configDir } })?.text).toBe(policy);
});

it('checks on first open and each minute, only once for repeated opens', async () => {
  await observeDashboardUploadProject(root);
  await observeDashboardUploadProject(root);
  await __drainDashboardUploads();
  expect(trigger).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(60000);
  expect(trigger).toHaveBeenCalledTimes(2);
  expect(trigger).toHaveBeenLastCalledWith({
    projectRoot: root,
    force: false,
    automatic: true,
    source: expect.objectContaining({ projectRoot: root }),
  });
});

it('drops the initiating request context and its tracked writes', async () => {
  const observed: unknown[] = [];
  trigger.mockImplementation(async () => {
    observed.push([currentToolCallActionMode(), currentWrittenStores()]);
  });
  await captureToolCall('read', async () => {
    recordStoreWrite('/tmp/initiating-store');
    await observeDashboardUploadProject(root);
  });
  await __drainDashboardUploads();
  await jest.advanceTimersByTimeAsync(60000);
  expect(observed).toEqual([
    ['write', []],
    ['write', []],
  ]);
});

it('drops Codex identity for both immediate work and the timer created inside a call', async () => {
  const observed: unknown[] = [];
  trigger.mockImplementation(async () => {
    observed.push(currentCodexRequest());
  });
  await withCodexRequest(
    {
      'x-codex-turn-metadata': {},
      sessionId: 'caller',
      'codex/sandbox-state-meta': { sandboxCwd: 'file:///tmp/caller' },
    },
    () => observeDashboardUploadProject(root)
  );
  await __drainDashboardUploads();
  await jest.advanceTimersByTimeAsync(60000);
  expect(observed).toEqual([undefined, undefined]);
});

it.each(['off', 'review'])(
  '%s does not create a timer or open a store to mark it',
  async (guard) => {
    if (guard === 'off') process.env.RBOOK_CHECKPOINT_SYNC = 'off';
    else process.env.RBOOK_AGENT_ROLE = 'review';
    await observeDashboardUploadProject('/missing/store');
    await markDashboardUploadOwed('/missing/store');
    await jest.advanceTimersByTimeAsync(600000);
    expect(trigger).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  }
);

it('keeps an off project observable without starting work until a later poll sees inheritance', async () => {
  const log = jest.spyOn(upload, 'uploadLog').mockImplementation(() => {});
  const marker = path.join(root, 'rbook/db/dashboard-uploads.off');
  fs.writeFileSync(marker, 'Reasonbook dashboard uploads off\n');
  await observeDashboardUploadProject(root);
  await __drainDashboardUploads();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(trigger).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
  fs.unlinkSync(marker);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(trigger).toHaveBeenCalledTimes(1);
  fs.writeFileSync(marker, 'partial');
  await jest.advanceTimersByTimeAsync(60_000);
  expect(trigger).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Unexpected dashboard-uploads.off'));
});
