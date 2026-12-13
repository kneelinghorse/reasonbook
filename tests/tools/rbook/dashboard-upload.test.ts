// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Snapshot uploads include committed WAL writes without changing their source store.
// ABOUTME: Explicit and automatic attempts share durable leases and surface real failures locally.

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { UPLOAD_LEASE_MS } from '../../../src/intelligence/project-upload-state';
import {
  assertUploadSource,
  requireUploadSource,
} from '../../../src/tools/rbook/dashboard-upload-policy';
import {
  readUploadProject,
  __resetDashboardUploadLifecycle,
  withUploadLease,
  withUploadSnapshot,
} from '../../../src/tools/rbook/dashboard-upload';

let root: string;
let config: string;
let database: string;
let graph: ProjectGraphRegistry;
let writer: Database.Database;
const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-upload-'));
  config = path.join(root, 'config');
  fs.mkdirSync(path.join(root, 'rbook', 'db'), { recursive: true });
  database = path.join(root, 'rbook', 'db', 'rbook.sqlite');
  writer = new Database(database);
  writer.pragma('journal_mode = WAL');
  writer.exec(
    'CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE witness(value TEXT)'
  );
  const add = writer.prepare('INSERT INTO metadata VALUES (?,?)');
  add.run('project_id', 'upload-test');
  add.run('project_name', 'Upload Test');
  add.run('dashboard_registered', 'true');
  writer.prepare('INSERT INTO witness VALUES (?)').run('committed in WAL');
  ProjectGraphRegistry.resetInstance();
  graph = await ProjectGraphRegistry.create({ configDir: config, ephemeralRoots: [] });
  graph.register({ project_id: 'upload-test', store_path: root, name: 'Upload Test' });
});
afterEach(() => {
  jest.restoreAllMocks();
  __resetDashboardUploadLifecycle();
  writer.close();
  ProjectGraphRegistry.resetInstance();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each(['expired', 'replaced'] as const)(
  'does not report recovery when a successful send has a %s lease',
  async (change) => {
    const first = graph.claimUpload('upload-test', true)!;
    graph.finishUpload('upload-test', first, { success: false, pauseReason: 'auth' });
    const outcome = await withUploadLease(root, true, async () => {
      const future = Date.now() + UPLOAD_LEASE_MS + 1;
      if (change === 'replaced')
        expect(graph.claimUpload('upload-test', true, future)).not.toBeNull();
      else
        jest
          .spyOn(graph, 'finishUpload')
          .mockImplementation((id, lease, result) =>
            ProjectGraphRegistry.prototype.finishUpload.call(graph, id, lease, result, future)
          );
      return { success: true };
    });
    expect(outcome).toMatchObject({ success: false });
    expect(outcome?.error).toContain('could not be committed');
    expect(graph.readUploadState('upload-test')).toMatchObject({
      blocked: true,
      pauseReason: 'auth',
      lastSyncedAt: null,
    });
  }
);

it('uploads a consistent WAL-inclusive backup twice and never changes the source bytes', async () => {
  const before = [digest(database), digest(database + '-wal')];
  let temp = '';
  for (let n = 0; n < 2; n++) {
    await withUploadSnapshot(requireUploadSource(root), async (file) => {
      temp = file;
      expect(file).not.toBe(database);
      const snapshot = new Database(file, { readonly: true });
      try {
        expect(snapshot.prepare('SELECT value FROM witness').pluck().get()).toBe(
          'committed in WAL'
        );
      } finally {
        snapshot.close();
      }
    });
    expect(fs.existsSync(temp)).toBe(false);
    expect([digest(database), digest(database + '-wal')]).toEqual(before);
  }
});

it('only registered stores qualify for automatic work, without inventing registration', () => {
  expect(readUploadProject(root)?.registered).toBe(true);
  writer.prepare("DELETE FROM metadata WHERE key='dashboard_registered'").run();
  expect(readUploadProject(root)?.registered).toBe(false);
});

it('a foreign store and NULL registration remain inactive, and later table creation is noticed', () => {
  writer.exec('DROP TABLE metadata');
  expect(readUploadProject(root)).toBeNull();
  writer.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT)');
  writer.prepare('INSERT INTO metadata VALUES (?,?)').run('project_id', 'upload-test');
  writer.prepare('INSERT INTO metadata VALUES (?,?)').run('dashboard_registered', null);
  expect(readUploadProject(root)?.registered).toBe(false);
  writer.prepare("UPDATE metadata SET value='true' WHERE key='dashboard_registered'").run();
  expect(readUploadProject(root)?.registered).toBe(true);
});

it('an explicit attempt leaves durable debt on failure and reports a capped error', async () => {
  await withUploadLease(root, true, async () => ({
    success: false,
    error: 'denied',
    blocked: true,
  }));
  expect(graph.readUploadState('upload-test')).toMatchObject({
    blocked: true,
    lastOutcome: 'failed',
    lastError: 'denied',
  });
  expect(graph.readUploadState('upload-test')?.firstOwedAt).not.toBeNull();
  let ran = false;
  await withUploadLease(root, false, async () => {
    ran = true;
    return { success: true };
  });
  expect(ran).toBe(false);
  await withUploadLease(root, true, async () => ({ success: true }));
  expect(graph.readUploadState('upload-test')).toMatchObject({
    blocked: false,
    firstOwedAt: null,
    lastOutcome: 'success',
  });
});

it('a racing mark stays owed after a successful snapshot upload', async () => {
  await withUploadLease(root, true, async () => {
    graph.markUploadOwed('upload-test');
    return { success: true };
  });
  expect(graph.readUploadState('upload-test')?.firstOwedAt).not.toBeNull();
});

function disableUploads(): void {
  fs.writeFileSync(
    path.join(path.dirname(database), 'dashboard-uploads.off'),
    'Reasonbook dashboard uploads off\n'
  );
}

it('a project veto before an explicit mark creates no new debt', async () => {
  const before = graph.readUploadState('upload-test');
  const send = jest.fn(async () => ({ success: true }));
  disableUploads();
  await expect(withUploadLease(root, true, send)).rejects.toThrow(/off/i);
  expect(send).not.toHaveBeenCalled();
  expect(graph.readUploadState('upload-test')).toEqual(before);
});

it('an admitted mark can finish, but a later veto prevents the claim', async () => {
  const mark = graph.markUploadOwed.bind(graph);
  jest.spyOn(graph, 'markUploadOwed').mockImplementationOnce((...args) => {
    const result = mark(...args);
    disableUploads();
    return result;
  });
  const claim = jest.spyOn(graph, 'claimUpload');
  const send = jest.fn(async () => ({ success: true }));
  await expect(withUploadLease(root, true, send)).rejects.toMatchObject({
    code: 'PROJECT_UPLOAD_OFF',
  });
  expect(claim).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(graph.readUploadState('upload-test')).toMatchObject({
    generation: 1,
    explicitGeneration: 1,
    lastAttemptAt: null,
  });
});

it('a setting fault during automatic work preserves the exact retry state', async () => {
  const due = Date.now() - 10 * 60000;
  graph.markUploadOwed('upload-test', due);
  const first = graph.claimUpload('upload-test', true, due)!;
  graph.finishUpload('upload-test', first, { success: false, error: 'HTTP 503' }, due);
  const before = graph.readUploadState('upload-test');
  await expect(
    withUploadLease(root, false, async (source) => {
      fs.mkdirSync(path.join(path.dirname(database), 'dashboard-uploads.lock'));
      assertUploadSource(source);
      return { success: true };
    })
  ).rejects.toMatchObject({ code: 'UPLOAD_POLICY_UNAVAILABLE' });
  expect(graph.readUploadState('upload-test')).toEqual(before);
});

it('a veto immediately after a claim restores the auth pause and leaves the admitted mark owed', async () => {
  const paused = graph.claimUpload('upload-test', true)!;
  graph.finishUpload('upload-test', paused, { success: false, pauseReason: 'project-key' });
  const before = graph.readUploadState('upload-test')!;
  const claim = graph.claimUpload.bind(graph);
  jest.spyOn(graph, 'claimUpload').mockImplementationOnce((...args) => {
    const lease = claim(...args);
    disableUploads();
    return lease;
  });
  const finish = jest.spyOn(graph, 'finishUpload');
  const send = jest.fn(async () => ({ success: true }));
  await expect(withUploadLease(root, true, send)).rejects.toThrow(/off/i);
  expect(send).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
  expect(graph.readUploadState('upload-test')).toEqual({
    ...before,
    firstOwedAt: expect.any(Number),
    latestWriteAt: expect.any(Number),
    generation: 1,
    explicitGeneration: 1,
  });
});

it('a waiting close observes the veto before trying to claim again', async () => {
  const current = graph.claimUpload('upload-test', true)!;
  const claim = graph.claimUpload.bind(graph);
  const retry = jest.spyOn(graph, 'claimUpload').mockImplementationOnce((...args) => {
    const lease = claim(...args);
    queueMicrotask(disableUploads);
    return lease;
  });
  const send = jest.fn(async () => ({ success: true }));
  // A second claim would otherwise retry until the holder's lease expired.
  retry.mockImplementation(() => {
    throw new Error('retried a claim after a project veto');
  });
  await expect(withUploadLease(root, true, send)).rejects.toThrow(/off/i);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(graph.readUploadState('upload-test')?.leaseToken).toBe(current.token);
});

it('a veto cannot turn an already admitted success into an unsent attempt', async () => {
  await withUploadLease(root, true, async () => {
    disableUploads();
    return { success: true };
  });
  expect(graph.readUploadState('upload-test')).toMatchObject({
    lastOutcome: 'success',
    lastSyncedAt: expect.any(Number),
    firstOwedAt: null,
  });
});

// s96-m01 (#629): macOS reaches one folder as /Users/… and as /System/Volumes/Data/…; realpath does
// not fold the two, so the guard compares device and inode too.
const DATA_VOLUME = '/System/Volumes/Data';
const itOnMac = process.platform === 'darwin' && fs.existsSync(DATA_VOLUME) ? it : it.skip;
itOnMac('accepts a registry row that names the store by its Data volume spelling', async () => {
  const spelled = DATA_VOLUME + fs.realpathSync.native(root);
  graph.register({ project_id: 'upload-test', store_path: spelled, name: 'Upload Test' });
  expect(graph.get('upload-test')?.store_path).toBe(spelled);
  let ran = false;
  await withUploadLease(root, true, async () => {
    ran = true;
    return { success: true };
  });
  expect(ran).toBe(true);
});

it('a registry exception after acceptance cannot erase the successful transmission', async () => {
  jest.spyOn(graph, 'finishUpload').mockImplementationOnce(() => {
    throw new Error('registry busy');
  });
  const logged = jest.spyOn(process.stderr, 'write');
  const result = await withUploadLease(root, true, async () => {
    disableUploads();
    return { success: true };
  });
  expect(result).toMatchObject({
    success: false,
    unrecordedSuccess: true,
    error: expect.stringMatching(/accepted.*could not be committed/i),
  });
  expect(logged.mock.calls.map(([s]) => String(s)).join(' ')).toContain('registry busy');
  expect(graph.readUploadState('upload-test')?.lastSyncedAt).toBeNull();
});
