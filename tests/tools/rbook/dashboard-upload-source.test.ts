// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Track the store through snapshot failure and local bookkeeping after remote admission.
// ABOUTME: Retargeting a directory alias cannot lend another project a registration or a key.

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { CredentialStore } from '../../../src/intelligence/credential-store';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { withUploadLease } from '../../../src/tools/rbook/dashboard-upload';
import { attemptDashboardUpload } from '../../../src/tools/rbook/dashboard-upload-attempt';
import { seedRbookDb } from '../../helpers/seedRbookDb';

const previous = { ...process.env };
let temp: string,
  root: string,
  alias: string,
  original: string,
  other: string,
  credentials: CredentialStore,
  graph: ProjectGraphRegistry;
const now = new Date().toISOString();
const record = { label: 'fixture', issuedAt: now, lastUsedAt: now };
const off = (file: string) =>
  fs.writeFileSync(
    path.join(path.dirname(file), 'dashboard-uploads.off'),
    'Reasonbook dashboard uploads off\n'
  );
let posts: string[], duringPost: () => void;
const registered = (file: string) => {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare("SELECT value FROM metadata WHERE key='dashboard_registered'").pluck().get();
  } finally {
    db.close();
  }
};
beforeEach(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-source-test-'));
  root = path.join(temp, 'alpha');
  alias = path.join(temp, 'alias');
  original = seedRbookDb(root, {
    projectId: 'alpha',
    slug: 'alpha',
    projectName: 'Alpha',
    owner: 'owner',
    dashboardProjectId: 'remote',
    rbookAddress: 'rbook://owner/alpha',
  });
  const bravo = path.join(temp, 'bravo');
  other = seedRbookDb(bravo, { projectId: 'bravo', slug: 'bravo', projectName: 'Bravo' });
  fs.symlinkSync(root, alias);
  off(other);
  delete process.env.RBOOK_DASHBOARD_API_KEY;
  process.env.RBOOK_CONFIG_DIR = path.join(temp, 'config');
  process.env.RBOOK_DASHBOARD_URL = 'http://127.0.0.1:9';
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  CredentialStore.resetInstance();
  graph = await ProjectGraphRegistry.create({
    configDir: process.env.RBOOK_CONFIG_DIR,
    ephemeralRoots: [],
  });
  credentials = await CredentialStore.create();
  await credentials.upsertUserScopedKey('parent', { ...record, key: 'user-key' });
  posts = [];
  duringPost = () => {
    fs.unlinkSync(alias);
    fs.symlinkSync(bravo, alias);
  };
});
afterEach(() => {
  jest.restoreAllMocks();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  CredentialStore.resetInstance();
  process.env = { ...previous };
  fs.rmSync(temp, { recursive: true, force: true });
});

async function prepare(mode: string) {
  if (mode === 'register') {
    const db = new Database(original);
    db.exec("DELETE FROM metadata WHERE key='dashboard_project_id'");
    db.close();
  } else {
    await credentials.upsertProjectKey(alias, {
      ...record,
      key: 'project-key',
      keyId: 'project',
      parentKeyId: 'parent',
    });
  }
  jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    const endpoint = new URL(String(url)).pathname;
    if (endpoint === '/api/projects/me')
      return Response.json({
        data: {
          user: { id: 'user', username: 'owner' },
          projects:
            mode === 'register'
              ? []
              : [{ id: 'remote', name: 'Alpha', slug: 'alpha', owner: 'owner', isOwner: true }],
        },
      });
    posts.push(endpoint);
    duringPost();
    if (endpoint === '/api/projects/register-new')
      return Response.json({
        data: {
          success: true,
          slug: 'alpha',
          projectId: 'remote',
          reregistered: false,
          key: 'new-key',
          keyId: 'new-project',
        },
      });
    if (endpoint === '/api/sync/sqlite-backfill')
      return Response.json({ data: { success: true, counts: {}, errors: [], durationMs: 1 } });
    throw new Error('Unexpected request ' + endpoint);
  });
}
const attempt = () =>
  withUploadLease(
    alias,
    true,
    async (source) => (await attemptDashboardUpload(alias, true, undefined, source)).outcome
  );

it('never marks the new target of an alias registered after a successful healing sync', async () => {
  await prepare('heal');
  const log = jest.spyOn(process.stderr, 'write');
  await expect(attempt()).resolves.toEqual({ success: true });
  expect(log.mock.calls.map(([line]) => line).join('')).not.toMatch(/the next close/i);
  expect(posts).toEqual(['/api/sync/sqlite-backfill']);
  expect(registered(other)).toBeUndefined();
  expect(registered(original)).toBeUndefined();
  expect(graph.readUploadState('alpha')?.lastOutcome).toBe('success');
});

it('keeps the historical failure but never repeats its remedy after off races a response', async () => {
  const log = jest.spyOn(process.stderr, 'write');
  const error = 'Registration refused. Delete the old project and close again.';
  await withUploadLease(alias, true, async () => {
    off(original);
    return { success: false, error };
  });
  expect(graph.readUploadState('alpha')?.lastError).toBe(error);
  const text = log.mock.calls.map(([line]) => line).join('');
  expect(text).not.toContain('Delete the old project');
  expect(text).toContain('uploads are off');
});

it('an off marker on the same store still allows recording an admitted healing success', async () => {
  await prepare('heal');
  duringPost = () => off(original);
  await expect(attempt()).resolves.toEqual({ success: true });
  expect(registered(original)).toBe('true');
  expect(registered(other)).toBeUndefined();
});

it('records first registration on the original handle without saving a project key on a stale alias', async () => {
  await prepare('register');
  await expect(attempt()).rejects.toMatchObject({ code: 'UPLOAD_POLICY_UNAVAILABLE' });
  expect(posts).toEqual(['/api/projects/register-new']);
  expect(registered(original)).toBe('true');
  expect(registered(other)).toBeUndefined();
  expect(await credentials.getProjectKey(alias)).toBeUndefined();
});

it.each(['heal', 'register'])(
  'a source moved during %s snapshot setup cancels without retry penalties',
  async (mode) => {
    await prepare(mode);
    const create = fs.mkdtempSync;
    jest.spyOn(fs, 'mkdtempSync').mockImplementation(((prefix: string) => {
      const result = create(prefix);
      if (prefix.endsWith('rbook-dashboard-upload-')) fs.renameSync(original, original + '.moved');
      return result;
    }) as typeof fs.mkdtempSync);
    await expect(attempt()).rejects.toMatchObject({ code: 'UPLOAD_POLICY_UNAVAILABLE' });
    expect(posts).toHaveLength(0);
    expect(graph.readUploadState('alpha')).toMatchObject({
      lastOutcome: null,
      failureCount: 0,
      nextAttemptAt: null,
      leaseToken: null,
      firstOwedAt: expect.any(Number),
    });
  }
);

it('cancels a rejected backup if the source disappeared while SQLite was copying it', async () => {
  await prepare('heal');
  jest.spyOn(Database.prototype, 'backup').mockImplementationOnce(async () => {
    fs.renameSync(original, original + '.moved');
    throw new Error('backup interrupted');
  });
  await expect(attempt()).rejects.toMatchObject({ code: 'UPLOAD_POLICY_UNAVAILABLE' });
  expect(posts).toEqual([]);
  expect(graph.readUploadState('alpha')).toMatchObject({
    lastOutcome: null,
    failureCount: 0,
    leaseToken: null,
    firstOwedAt: expect.any(Number),
  });
});

it.each(['veto', 'sync', 'register'])(
  'a busy snapshot directory cannot change the %s result',
  async (mode) => {
    await prepare(mode === 'register' ? 'register' : 'heal');
    duringPost = () => {};
    if (mode === 'veto') {
      const backup = Database.prototype.backup;
      jest.spyOn(Database.prototype, 'backup').mockImplementationOnce(async function (
        this: Database.Database,
        file
      ) {
        const result = await backup.call(this, file);
        off(original);
        return result;
      });
    }
    const remove = fs.rmSync;
    const busy: string[] = [];
    jest.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (path.basename(String(file)).startsWith('rbook-dashboard-upload-')) {
        busy.push(String(file));
        throw Object.assign(new Error('busy snapshot'), { code: 'EBUSY' });
      }
      remove(file, options);
    });
    try {
      if (mode === 'veto') {
        await expect(attempt()).rejects.toMatchObject({ code: 'PROJECT_UPLOAD_OFF' });
        expect(posts).toEqual([]);
        expect(graph.readUploadState('alpha')).toMatchObject({
          lastOutcome: null,
          failureCount: 0,
          leaseToken: null,
          firstOwedAt: expect.any(Number),
        });
      } else {
        await expect(attempt()).resolves.toEqual({ success: true });
        expect(registered(original)).toBe('true');
        expect(posts).toEqual(
          mode === 'register'
            ? ['/api/projects/register-new', '/api/sync/sqlite-backfill']
            : ['/api/sync/sqlite-backfill']
        );
        expect(graph.readUploadState('alpha')?.lastOutcome).toBe('success');
      }
      expect(busy).toHaveLength(mode === 'register' ? 2 : 1);
    } finally {
      for (const directory of busy) remove(directory, { recursive: true, force: true });
    }
  }
);
