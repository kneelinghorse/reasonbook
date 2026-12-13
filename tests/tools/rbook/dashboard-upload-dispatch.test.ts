// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Dashboard upload debt follows real MCP writes, including writes after first-store upkeep.
// ABOUTME: Status and review disclose the same project-local upload receipt without changing data contracts.

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../src/tools/rbook/dashboard-upload-scheduler', () => ({
  observeDashboardUploadProject: jest.fn(async () => undefined),
  markDashboardUploadOwed: jest.fn(async () => undefined),
  readDashboardUploadStatus: jest.fn(async () => null),
}));

import { buildMissionProtocolContext, executeMissionProtocolTool } from '../../../src/index';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { rbookStatus, formatStatusForLLM } from '../../../src/tools/rbook/rbook-status';
import * as uploadScheduler from '../../../src/tools/rbook/dashboard-upload-scheduler';
import { UPLOAD_MARKER, UPLOAD_OFF_BYTES } from '../../../src/tools/rbook/dashboard-upload-policy';
import {
  closeUploadReceipt,
  formatUploadReceipt,
} from '../../../src/tools/rbook/dashboard-upload-receipt';
import {
  resetFirstWriteMaintenance,
  storeNeedsFirstWriteMaintenance,
} from '../../../src/tools/rbook/first-write-maintenance';
import { reidentifyRbookTestStore, seedRbookDb } from '../../helpers/seedRbookDb';

const uploads = jest.mocked(uploadScheduler);

let context: Awaited<ReturnType<typeof buildMissionProtocolContext>>;
let root: string;
let id: string;
let config: string | undefined;
let sync: string | undefined;
let role: string | undefined;

beforeAll(async () => {
  context = await buildMissionProtocolContext();
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-upload-dispatch-'));
  seedRbookDb(root, { projectName: 'Upload dispatch' });
  id = reidentifyRbookTestStore(root);
  config = process.env.RBOOK_CONFIG_DIR;
  sync = process.env.RBOOK_CHECKPOINT_SYNC;
  role = process.env.RBOOK_AGENT_ROLE;
  process.env.RBOOK_CONFIG_DIR = path.join(root, 'config');
  process.env.RBOOK_CHECKPOINT_SYNC = 'on';
  delete process.env.RBOOK_AGENT_ROLE;
  RbookDetector.resetInstance();
  ProjectGraphRegistry.resetInstance();
  resetFirstWriteMaintenance();
  jest.clearAllMocks();
  uploads.readDashboardUploadStatus.mockResolvedValue(null);
});

afterEach(() => {
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  resetFirstWriteMaintenance();
  for (const [key, value] of Object.entries({
    RBOOK_CONFIG_DIR: config,
    RBOOK_CHECKPOINT_SYNC: sync,
    RBOOK_AGENT_ROLE: role,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const dispatch = (tool: string, args: Record<string, unknown> = {}) =>
  executeMissionProtocolTool(tool, { ...args, projectRoot: root }, context);
const textOf = (result: Awaited<ReturnType<typeof dispatch>>): string =>
  result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
const capture = (content: string) =>
  dispatch('rbook_session', { action: 'capture', category: 'context', content });

it('observes the resolved project even on a read so a surviving process can pay prior upload debt', async () => {
  const result = await dispatch('rbook_review');
  expect(result.isError).not.toBe(true);
  expect(uploads.observeDashboardUploadProject).toHaveBeenCalledWith(root);
  expect(uploads.markDashboardUploadOwed).not.toHaveBeenCalled();
});

it('marks every real write, including the second write after first-store upkeep is complete', async () => {
  expect((await capture('First real write.')).isError).not.toBe(true);
  expect(storeNeedsFirstWriteMaintenance(root)).toBe(false);
  expect((await capture('A later real write.')).isError).not.toBe(true);
  const written = path.join(root, 'rbook/db/rbook.sqlite');
  expect(uploads.markDashboardUploadOwed.mock.calls).toEqual([
    [root, written],
    [root, written],
  ]);
});

it('overlapping writes mark their own resolved stores once, never a server or registry default', async () => {
  const other = path.join(root, 'other');
  seedRbookDb(other, { projectName: 'Other upload dispatch' });
  reidentifyRbookTestStore(other);
  const results = await Promise.all([
    capture('Write for the first project.'),
    executeMissionProtocolTool(
      'rbook_session',
      {
        action: 'capture',
        category: 'context',
        content: 'Write for the other project.',
        projectRoot: other,
      },
      context
    ),
  ]);
  expect(results.every((result) => result.isError !== true)).toBe(true);
  expect(uploads.markDashboardUploadOwed.mock.calls.map(([project]) => project).sort()).toEqual(
    [root, other].sort()
  );
});

it.each([
  ['read', 'rbook_review', {}],
  ['write-classified report', 'rbook_sprint', { action: 'analytics' }],
  ['refusal', 'rbook_decisions', { action: 'update', status: 'archived' }],
  ['onboard', 'rbook_agent_onboard', {}],
  ['onboard feedback', 'rbook_agent_onboard', { agentFeedback: 'The opener is useful.' }],
] as const)('%s creates no upload debt', async (_label, tool, args) => {
  await dispatch(tool, args);
  expect(uploads.markDashboardUploadOwed).not.toHaveBeenCalled();
});

it('a disabled sync leaves a real local write successful without scheduling uploads', async () => {
  process.env.RBOOK_CHECKPOINT_SYNC = 'off';
  expect((await capture('Local-only write.')).isError).not.toBe(true);
  expect(uploads.markDashboardUploadOwed).not.toHaveBeenCalled();
});

it('the review role refuses a write before it creates upload debt', async () => {
  process.env.RBOOK_AGENT_ROLE = 'review';
  const result = await capture('A review must not write.');
  expect(result.isError).toBe(true);
  expect(uploads.markDashboardUploadOwed).not.toHaveBeenCalled();
});

it('status carries the upload receipt in warnings and text while keeping the five-field data contract', async () => {
  const line = 'Dashboard upload: failed; HTTP 403; automatic uploads paused.';
  uploads.readDashboardUploadStatus.mockResolvedValue(line);
  const result = await rbookStatus({ projectRoot: root });
  expect(result.success).toBe(true);
  expect(uploads.readDashboardUploadStatus).toHaveBeenCalledWith(root);
  expect(result.warnings).toContain(line);
  expect(formatStatusForLLM(result)).toContain(line);
  expect(Object.keys(result.data!).sort()).toEqual([
    'auth_tier',
    'dashboard_url',
    'last_delivery_observed_at',
    'last_sync_at',
    'rbook_address',
  ]);
});

it('review carries upload attention once in the digest without a duplicate warning', async () => {
  await dispatch('rbook_review');
  const graph = await ProjectGraphRegistry.create();
  graph.register({ project_id: id, store_path: root, name: 'Upload dispatch' });
  graph.markUploadOwed(id, Date.now(), true);
  const lease = graph.claimUpload(id, true)!;
  graph.finishUpload(id, lease, { success: false, pauseReason: 'auth' });
  const result = await dispatch('rbook_review');
  expect(result.isError).not.toBe(true);
  expect(uploads.readDashboardUploadStatus).not.toHaveBeenCalled();
  expect(textOf(result).split('Dashboard upload:')).toHaveLength(2);
  expect(textOf(result)).toContain('reason auth');
  expect(JSON.stringify(result.structuredContent)).not.toContain('Dashboard upload:');
  expect(result.structuredContent).not.toHaveProperty('data.dashboardUpload');
});

it('an explicit close names why no upload starts in its own receipt', async () => {
  process.env.RBOOK_CHECKPOINT_SYNC = 'off';
  await capture('A close receipt must disclose an intentionally disabled upload.');
  const result = await dispatch('rbook_session', { action: 'complete', summary: 'Receipt test' });
  expect(result.isError).not.toBe(true);
  expect(textOf(result)).toContain('Dashboard upload: not started (off)');
});

describe('live project policy in dispatched answers', () => {
  const marker = () => path.join(root, 'rbook/db', UPLOAD_MARKER);
  const settings = [
    [UPLOAD_OFF_BYTES, 'project uploads off'],
    ['partial', 'project upload policy unavailable'],
    [null, 'project uploads inherit'],
  ] as const;

  beforeEach(() => {
    // Observe and mark stay stubbed so no timer can consume the evidence under inspection.
    uploads.readDashboardUploadStatus.mockImplementation(
      jest.requireActual<typeof uploadScheduler>(
        '../../../src/tools/rbook/dashboard-upload-scheduler'
      ).readDashboardUploadStatus
    );
  });

  async function answers(policy: string): Promise<string[]> {
    const results = [];
    for (const tool of ['rbook_status', 'rbook_review']) {
      const answer = await dispatch(tool);
      expect(answer.structuredContent).toMatchObject({ success: true });
      const text = textOf(answer);
      expect(text.match(/Dashboard upload:/g)).toHaveLength(1);
      expect(text.split(policy)).toHaveLength(2);
      if (tool === 'rbook_review')
        expect(JSON.stringify(answer.structuredContent)).not.toContain(policy);
      results.push(text);
    }
    return results;
  }

  it.each(settings)('discloses %s without inventing registry history', async (bytes, policy) => {
    if (bytes) fs.writeFileSync(marker(), bytes);
    const graph = await ProjectGraphRegistry.create();
    for (const text of await answers(policy))
      expect(text).not.toMatch(/last success|next automatic try/);
    expect(graph.getByStorePath(root)).toBeNull();
  });

  it('a failed registry lookup cannot mask the project choice beside an existing process gate', async () => {
    process.env.RBOOK_CHECKPOINT_SYNC = 'off';
    fs.writeFileSync(marker(), UPLOAD_OFF_BYTES);
    const lookup = jest
      .spyOn(ProjectGraphRegistry, 'create')
      .mockRejectedValue(new Error('database is locked'));
    try {
      const status = await uploads.readDashboardUploadStatus(root);
      expect(status).toContain('project uploads off');
      expect(status).toMatch(/history unavailable.*locked/);
      const receipt = await closeUploadReceipt(root);
      expect(receipt).toMatchObject({ started: false, why: 'off', projectPolicy: 'off' });
      expect(formatUploadReceipt(receipt)).toContain('last success unknown');
      expect(formatUploadReceipt(receipt)).toMatch(
        /not started \(off\).*project uploads off.*locked/
      );
    } finally {
      lookup.mockRestore();
    }
  });

  it.each(['deleted', 'replaced'] as const)(
    'source failure keeps verified %s history but can never start work',
    async (hold) => {
      const graph = await ProjectGraphRegistry.create();
      graph.register({ project_id: id, store_path: root, name: 'Upload dispatch' });
      const last = Date.now() - 60_000;
      graph.updateLastSynced(id, last);
      graph.finishUpload(id, graph.claimUpload(id, true)!, { success: false, pauseReason: hold });
      const before = graph.readUploadState(id);
      const start = jest.fn();
      const file = path.join(root, 'rbook/db/rbook.sqlite');
      if (hold === 'deleted') fs.mkdirSync(path.join(root, '.rbook-migration.lock'));
      else fs.linkSync(file, path.join(root, 'linked.sqlite'));
      const lastSuccessAt = new Date(last).toISOString();
      const receipt = await closeUploadReceipt(root, start);
      expect(receipt).toMatchObject({
        started: false,
        why: hold,
        projectPolicy: 'unavailable',
        lastSuccessAt,
        paused: { reason: hold },
        nextAttemptAt: null,
        error: expect.stringMatching(/withheld/),
      });
      for (const text of [
        formatUploadReceipt(receipt),
        await uploads.readDashboardUploadStatus(root),
      ]) {
        expect(text).toContain('project upload policy unavailable');
        expect(text).toContain(hold);
        expect(text).toContain(lastSuccessAt);
      }
      expect(start).not.toHaveBeenCalled();
      expect(graph.readUploadState(id)).toEqual(before);
    }
  );

  it('a process gate still reports an unavailable setting on a store without an ID', async () => {
    process.env.RBOOK_CHECKPOINT_SYNC = 'off';
    const db = new Database(path.join(root, 'rbook/db/rbook.sqlite'));
    db.exec("DELETE FROM metadata WHERE key='project_id'");
    db.close();
    fs.writeFileSync(marker(), 'damaged');
    const receipt = await closeUploadReceipt(root);
    expect(receipt).toMatchObject({
      started: false,
      why: 'off',
      projectPolicy: 'unavailable',
      error: expect.stringContaining('Unexpected dashboard-uploads.off'),
    });
    expect(formatUploadReceipt(receipt)).toContain('project upload policy unavailable');
  });

  it.each([false, true])(
    'rechecks before displaying stored remedies (legacy=%s)',
    async (legacy) => {
      if (legacy) {
        const db = new Database(path.join(root, 'rbook/db/rbook.sqlite'));
        db.exec('DROP VIEW IF EXISTS sprint_summary; ALTER TABLE sprints DROP COLUMN end_date');
        db.close();
      }
      const graph = await ProjectGraphRegistry.create();
      graph.register({ project_id: id, store_path: root, name: 'Upload dispatch' });
      const time = Date.now() - 60_000;
      graph.updateLastSynced(id, time);
      graph.markUploadOwed(id, time, true);
      graph.finishUpload(id, graph.claimUpload(id, true)!, {
        success: false,
        error: 'Registration refused: delete the hosted record and close again.',
      });
      const before = graph.readUploadState(id);
      expect(before?.nextAttemptAt).toBeTruthy();
      for (const [bytes, policy] of settings) {
        if (bytes) fs.writeFileSync(marker(), bytes);
        else fs.unlinkSync(marker());
        const [status, review] = await answers(policy);
        if (legacy) expect(review).toContain('Due review unavailable: no sprints table');
        for (const text of [status, review]) {
          expect(text).toContain('last success ' + new Date(time).toISOString());
          expect(text).toContain('failed');
          expect(text).toContain('pending');
          if (bytes)
            expect(text).not.toMatch(/delete the hosted record|close again|next automatic try/);
          else {
            expect(text).toContain('delete the hosted record and close again');
            expect(text).toContain('next automatic try');
          }
        }
        expect(graph.readUploadState(id)).toEqual(before);
      }
      seedRbookDb(root, { projectId: 'successor' });
      for (const text of await answers('project uploads inherit')) {
        expect(text).not.toMatch(/delete the hosted record|next automatic try|last success/);
      }
    }
  );

  it.each(settings.slice(0, 2))(
    'keeps terminal holds beside %s in a local close',
    async (bytes, policy) => {
      process.env.RBOOK_CHECKPOINT_SYNC = 'off';
      await capture('Preserve the terminal hold while closing locally.');
      const graph = await ProjectGraphRegistry.create();
      const id = graph.getByStorePath(root)!;
      const time = Date.now() - 60_000;
      graph.updateLastSynced(id, time);
      graph.finishUpload(id, graph.claimUpload(id, true)!, {
        success: false,
        pauseReason: 'deleted',
      });
      fs.writeFileSync(marker(), bytes!);
      const close = await dispatch('rbook_session', {
        action: 'complete',
        summary: 'Local receipt',
      });
      expect(close.structuredContent).toMatchObject({
        success: true,
        data: {
          dashboardUpload: {
            started: false,
            why: 'deleted',
            nextAttemptAt: null,
            lastSuccessAt: new Date(time).toISOString(),
            projectPolicy: bytes === UPLOAD_OFF_BYTES ? 'off' : 'unavailable',
          },
        },
      });
      expect(textOf(close).split(policy)).toHaveLength(2);
      expect(textOf(close)).toContain('not started (deleted)');
      for (const text of await answers(policy)) {
        expect(text).toContain('reason deleted');
        expect(text).not.toMatch(/next automatic try|next check/);
      }
    }
  );

  it('a positive receipt describes detached work without confirming delivery', () => {
    expect(
      formatUploadReceipt({
        started: true,
        why: null,
        paused: null,
        lastSuccessAt: null,
        nextAttemptAt: null,
      })
    ).toMatch(/started for this close.*delivery unconfirmed/);
  });
});
