// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m08 (next step 948): revoke drops a project key the dashboard no longer has, on a real credentials
// ABOUTME: file and a loopback double: 404 or 403 to the revoke and 401 to the key itself, and nothing else.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { CredentialStore } from '../../../src/intelligence/credential-store';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { DashboardClient } from '../../../src/tools/rbook/dashboard-client';
import { rbookAuth } from '../../../src/tools/rbook/rbook-auth';
import { call } from '../../helpers/replica-fixture';

/** The os module object every other module holds, which a spy can reach (the namespace import cannot). */
const nodeOs = jest.requireActual<typeof import('os')>('os');

const ENV = [
  'RBOOK_CONFIG_DIR',
  'RBOOK_DASHBOARD_URL',
  'RBOOK_DASHBOARD_API_KEY',
  'RBOOK_AGENT_ROLE',
] as const;
const DEAD = 'cmk_dead_project_key';
const LIVE = 'cmk_live_project_key';
const USER = 'cmk_user_key';

let tmp: string;
let server: http.Server;
let saved: Record<string, string | undefined>;
let requests: string[];
/** What the double answers to the revoke, and which keys /me refuses with 401. */
let revokeStatus: number;
let refused: Set<string>;

beforeEach(async () => {
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-dead-key-')));
  process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
  delete process.env.RBOOK_DASHBOARD_API_KEY;
  delete process.env.RBOOK_AGENT_ROLE;
  CredentialStore.resetInstance();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  requests = [];
  revokeStatus = 404;
  refused = new Set([DEAD]);
  server = http.createServer((req, res) => {
    const key = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    requests.push(`${req.method} ${req.url} ${key}`);
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    const answer = (status: number, body: unknown) => {
      res.statusCode = status;
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && /^\/api\/keys\/[^/]+\/revoke$/.test(req.url ?? '')) {
      if (revokeStatus === 200)
        answer(200, { data: { keyId: 'x', revokedAt: '2026-12-03T00:00:00.000Z' } });
      else answer(revokeStatus, { success: false, error: `Revoke answered ${revokeStatus}` });
      return;
    }
    if (req.url === '/api/projects/me') {
      if (refused.has(key)) answer(401, { success: false, error: 'Invalid API key' });
      else answer(200, { data: { user: { id: 'u', username: 'derek' }, projects: [] } });
      return;
    }
    answer(404, { error: 'Unexpected request' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.RBOOK_DASHBOARD_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  jest.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  CredentialStore.resetInstance();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  for (const key of ENV)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  fs.rmSync(tmp, { recursive: true, force: true });
});

const issuedAt = () => new Date(Date.now() - 1000).toISOString();

/** The credential store, refused unless it sits inside this test's scratch folder, before any write. */
async function isolatedStore(): Promise<CredentialStore> {
  const store = await CredentialStore.create();
  if (!store.path.startsWith(`${tmp}${path.sep}`))
    throw new Error(`The credential store is outside the test's scratch folder: ${store.path}`);
  return store;
}

async function userKey(store: CredentialStore): Promise<void> {
  await store.upsertUserScopedKey('user-id', {
    key: USER,
    label: 'user',
    issuedAt: issuedAt(),
    lastUsedAt: issuedAt(),
  });
}

async function projectKey(
  store: CredentialStore,
  folder: string,
  key: string,
  keyId: string,
  pending?: { key: string; keyId: string }
): Promise<void> {
  await store.upsertProjectKey(folder, {
    key,
    keyId,
    parentKeyId: 'user-id',
    label: 'project',
    issuedAt: issuedAt(),
    lastUsedAt: issuedAt(),
    ...(pending ? { pendingRevoke: { ...pending, revokeAt: issuedAt() } } : {}),
  });
}

const credentialsFile = () => path.join(process.env.RBOOK_CONFIG_DIR!, 'credentials.json');
const fileRows = (): Record<string, unknown> =>
  (
    JSON.parse(fs.readFileSync(credentialsFile(), 'utf8')) as {
      projectKeys: Record<string, unknown>;
    }
  ).projectKeys;

describe('s114-m08 (next step 948): a project key the dashboard no longer has', () => {
  it('is dropped by folder on 404 and 401, every other row byte-identical, naming the address asked', async () => {
    const store = await isolatedStore();
    await userKey(store);
    const dead = path.join(tmp, 'deleted-project');
    const kept = path.join(tmp, 'kept-project');
    fs.mkdirSync(dead);
    fs.mkdirSync(kept);
    await projectKey(store, dead, DEAD, 'dead-id');
    await projectKey(store, kept, LIVE, 'live-id');
    const before = JSON.stringify(fileRows()[path.resolve(kept)]);

    const result = await rbookAuth({ action: 'revoke', projectRoot: dead });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      action: 'revoke',
      keyId: 'dead-id',
      scope: 'project',
      revokedAt: null,
      removedLocally: {
        removedFolders: [path.resolve(dead)],
        pendingClearedFolders: [],
        baseUrl: process.env.RBOOK_DASHBOARD_URL,
      },
    });
    expect(Object.keys(fileRows())).toEqual([path.resolve(kept)]);
    expect(JSON.stringify(fileRows()[path.resolve(kept)])).toBe(before);
    // The revoke went with the user key; the probe with the folder's own key.
    expect(requests).toEqual([
      `POST /api/keys/dead-id/revoke ${USER}`,
      `GET /api/projects/me ${DEAD}`,
    ]);
  });

  it.each([
    [404, 'a key that still answers'],
    [403, 'a key that still answers'],
  ])('keeps the row and the refusal on %s with %s', async (status) => {
    revokeStatus = status;
    refused = new Set();
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'alive');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    const before = fs.readFileSync(credentialsFile(), 'utf8');
    const result = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain(`Revoke answered ${status}`);
    expect(fs.readFileSync(credentialsFile(), 'utf8')).toBe(before);
  });

  it('drops on 403 and 401 too', async () => {
    revokeStatus = 403;
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'forbidden');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    const result = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(result.success).toBe(true);
    expect(fileRows()).toEqual({});
  });

  it('keeps the refusal for a revoke that fails another way', async () => {
    revokeStatus = 500;
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'server-error');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    const result = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(result.success).toBe(false);
    expect(Object.keys(fileRows())).toEqual([path.resolve(folder)]);
    expect(requests.filter((request) => request.startsWith('GET /api/projects/me'))).toEqual([]);
  });

  it('finds a row whose folder is gone, by its key id', async () => {
    const store = await isolatedStore();
    await userKey(store);
    const gone = path.join(tmp, 'gone');
    await projectKey(store, gone, DEAD, 'dead-id');
    expect(fs.existsSync(gone)).toBe(false);
    const result = await rbookAuth({ action: 'revoke', keyId: 'dead-id' });
    expect(result.success).toBe(true);
    expect(fileRows()).toEqual({});
  });

  it('clears a pending-revoke slot holding the dead id and keeps the live key beside it', async () => {
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'rotated');
    fs.mkdirSync(folder);
    await projectKey(store, folder, LIVE, 'live-id', { key: DEAD, keyId: 'dead-id' });
    const result = await rbookAuth({ action: 'revoke', keyId: 'dead-id' });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      removedLocally: { removedFolders: [], pendingClearedFolders: [path.resolve(folder)] },
    });
    const row = fileRows()[path.resolve(folder)] as { keyId: string; pendingRevoke?: unknown };
    expect(row.keyId).toBe('live-id');
    expect(row.pendingRevoke).toBeUndefined();
  });

  it('sends the revoke with an environment key when no user key is stored', async () => {
    process.env.RBOOK_DASHBOARD_API_KEY = USER;
    const store = await isolatedStore();
    const folder = path.join(tmp, 'env-key');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    const result = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(result.success).toBe(true);
    expect(fileRows()).toEqual({});
  });

  it('keeps the refusal it gave before with no user credential at all', async () => {
    const store = await isolatedStore();
    const folder = path.join(tmp, 'no-user');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    const result = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(result.error?.code).toBe('DASHBOARD_NOT_CONFIGURED');
    expect(Object.keys(fileRows())).toEqual([path.resolve(folder)]);
  });

  it('drops nothing when the probe resolves another key than the one revoked', async () => {
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'resolved-elsewhere');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    // A resolution that answers 401 but is not the folder's project key proves nothing about it.
    jest.spyOn(DashboardClient, 'fromEnvForProject').mockResolvedValue({
      success: true,
      data: {
        client: new DashboardClient({ baseUrl: process.env.RBOOK_DASHBOARD_URL!, apiKey: DEAD }),
        keySource: 'user-scoped',
        matchedProjectRoot: null,
      },
    } as never);
    const result = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(result.success).toBe(false);
    expect(Object.keys(fileRows())).toEqual([path.resolve(folder)]);
  });

  it("drops nothing when the folder's row holds another key id by the time it is probed (critic round 1)", async () => {
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'reissued-meanwhile');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    const real = store.getProjectKey.bind(store);
    jest
      .spyOn(store, 'getProjectKey')
      .mockImplementation(async (root) => ({ ...(await real(root))!, keyId: 'reissued-id' }));
    const result = await rbookAuth({ action: 'revoke', keyId: 'dead-id' });
    expect(result.success).toBe(false);
    expect(Object.keys(fileRows())).toEqual([path.resolve(folder)]);
  });

  it('keeps a row reissued between the probe and the removal (critic round 1)', async () => {
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'reissued-after-probe');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    const real = store.getProjectKey.bind(store);
    let reads = 0;
    // The probe's two reads see the dead key; the read just before the removal sees a new one.
    jest.spyOn(store, 'getProjectKey').mockImplementation(async (root) => {
      reads += 1;
      const row = (await real(root))!;
      return reads > 2 ? { ...row, keyId: 'reissued-id' } : row;
    });
    const result = await rbookAuth({ action: 'revoke', keyId: 'dead-id' });
    // Nothing was removed, so the answer is the revoke's own refusal, not a claimed removal.
    expect(result.success).toBe(false);
    expect(Object.keys(fileRows())).toEqual([path.resolve(folder)]);
  });

  it('keeps a pending slot whose key still answers beside the 404 (critic round 1)', async () => {
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'pending-alive');
    fs.mkdirSync(folder);
    await projectKey(store, folder, LIVE, 'live-id', {
      key: 'cmk_pending_alive',
      keyId: 'dead-id',
    });
    const before = fs.readFileSync(credentialsFile(), 'utf8');
    const result = await rbookAuth({ action: 'revoke', keyId: 'dead-id' });
    expect(result.success).toBe(false);
    expect(fs.readFileSync(credentialsFile(), 'utf8')).toBe(before);
  });

  it('revokes a row with its key id but no key by that id as before, and never probes it (critic round 1)', async () => {
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'no-key');
    fs.mkdirSync(folder);
    await projectKey(store, folder, '', 'keyless-id');
    const refusedRevoke = await rbookAuth({ action: 'revoke', keyId: 'keyless-id' });
    expect(refusedRevoke.success).toBe(false);
    expect(Object.keys(fileRows())).toEqual([path.resolve(folder)]);
    expect(requests.filter((request) => !request.startsWith('POST /api/keys/'))).toEqual([]);
    revokeStatus = 200;
    const revoked = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(revoked.success).toBe(true);
    expect(fileRows()).toEqual({});
  });

  it('refuses a row with no key id by its folder, changing nothing', async () => {
    const store = await isolatedStore();
    await userKey(store);
    const folder = path.join(tmp, 'no-key-id');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, '');
    const before = fs.readFileSync(credentialsFile(), 'utf8');
    const result = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(result.error?.code).toBe('CREDENTIAL_INCOMPLETE');
    expect(result.error?.message).toContain(`The project key stored for ${folder} has no key id`);
    expect(fs.readFileSync(credentialsFile(), 'utf8')).toBe(before);
    expect(requests).toEqual([]);
  });

  it('answers CREDENTIAL_NOT_FOUND with no credentials file, and the review role refuses the call', async () => {
    const folder = path.join(tmp, 'nothing-stored');
    fs.mkdirSync(folder);
    const none = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(none.error?.code).toBe('CREDENTIAL_NOT_FOUND');
    expect(fs.existsSync(credentialsFile())).toBe(false);
    process.env.RBOOK_AGENT_ROLE = 'review';
    const review = await call('rbook_auth', { action: 'revoke', projectRoot: folder });
    expect(review.success).toBe(false);
    // The role guard's own refusal, not the folder's (critic round 1).
    expect(JSON.stringify(review)).toContain('read-only-agent-guard');
    expect(requests).toEqual([]);
  });

  it('drops a dead key stored in the legacy config folder', async () => {
    // Jest's process.env does not reach os.homedir(), so the home folder is faked where it is read.
    jest.spyOn(nodeOs, 'homedir').mockReturnValue(tmp);
    delete process.env.RBOOK_CONFIG_DIR;
    const legacy = path.join(tmp, '.config', 'cmos-mcp');
    fs.mkdirSync(legacy, { recursive: true });
    CredentialStore.resetInstance();
    const store = await isolatedStore();
    expect(store.path).toBe(path.join(legacy, 'credentials.json'));
    await userKey(store);
    const folder = path.join(tmp, 'legacy-held');
    fs.mkdirSync(folder);
    await projectKey(store, folder, DEAD, 'dead-id');
    const result = await rbookAuth({ action: 'revoke', projectRoot: folder });
    expect(result.success).toBe(true);
    const rows = JSON.parse(fs.readFileSync(path.join(legacy, 'credentials.json'), 'utf8')) as {
      projectKeys: Record<string, unknown>;
    };
    expect(rows.projectKeys).toEqual({});
  });
});
