// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m08: a credentials.json that exists but cannot be read, parsed or validated is never overwritten, and
// ABOUTME: every call that would have reasonbook.ai issue or change a key stops before its first request.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { runDeviceCodeFlow } from '../../src/auth/device-code';
import { recoverProjectKey, runStartupCredentialCheck } from '../../src/auth/project-key-capture';
import { CredentialFileUnreadableError } from '../../src/intelligence/credential-file';
import { CredentialStore } from '../../src/intelligence/credential-store';
import { ProjectGraphRegistry } from '../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../src/intelligence/rbook-detector';
import { checkAndRegister } from '../../src/tools/rbook/checkpoint-registration';
import { DashboardClient } from '../../src/tools/rbook/dashboard-client';
import { rbookAuth } from '../../src/tools/rbook/rbook-auth';
import { seedRbookDb } from '../helpers/seedRbookDb';

const ENV = ['RBOOK_CONFIG_DIR', 'RBOOK_DASHBOARD_URL', 'RBOOK_DASHBOARD_API_KEY'] as const;
const REMEDY = 'Repair its JSON, or move it aside and sign in again';

let tmp: string;
let server: http.Server;
let requests: string[];
let saved: Record<string, string | undefined>;
/** Set when a test makes the file unusable after its first read, for the registration check. */
let onMe: (() => void) | null;

beforeEach(async () => {
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-unusable-creds-')));
  process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
  delete process.env.RBOOK_DASHBOARD_API_KEY;
  CredentialStore.resetInstance();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  requests = [];
  onMe = null;
  server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/projects/me') {
      onMe?.();
      res.end(JSON.stringify({ data: { user: { id: 'u', username: 'derek' }, projects: [] } }));
      return;
    }
    if (req.url === '/api/projects/mine') {
      res.end(JSON.stringify({ data: { projects: [] } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'Unexpected request' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.RBOOK_DASHBOARD_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  jest.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const file = path.join(tmp, 'config', 'credentials.json');
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  CredentialStore.resetInstance();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  for (const key of ENV)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A store refused unless it sits in this test's scratch folder, before anything is written. */
async function isolatedStore(): Promise<CredentialStore> {
  const store = await CredentialStore.create();
  if (!store.path.startsWith(`${tmp}${path.sep}`))
    throw new Error(`The credential store is outside the test's scratch folder: ${store.path}`);
  return store;
}

const VALID = JSON.stringify({
  version: 1,
  userScopedKeys: {
    'user-id': {
      key: 'cmk_user',
      label: 'user',
      issuedAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: '2026-12-01T00:00:00.000Z',
    },
  },
  projectKeys: {},
  updatedAt: '2026-12-01T00:00:00.000Z',
});

/** The three arms: what is written, and how the file is made unusable. */
const ARMS = [
  ['does not parse', (file: string) => fs.writeFileSync(file, '{ "version": 1, "userScoped')],
  ['parses and lacks its key maps', (file: string) => fs.writeFileSync(file, '{"version": 1}')],
  [
    'parses with a version that is not a number',
    (file: string) =>
      fs.writeFileSync(file, '{"version": "1", "userScopedKeys": {}, "projectKeys": {}}'),
  ],
  [
    'cannot be read',
    (file: string) => {
      fs.writeFileSync(file, VALID);
      fs.chmodSync(file, 0o000);
    },
  ],
] as const;

/** Breaks the file one arm's way and returns a reader of its bytes, made readable to compare. */
async function broken(
  arm: (file: string) => void
): Promise<{ store: CredentialStore; bytes: () => Buffer }> {
  const store = await isolatedStore();
  arm(store.path);
  return {
    store,
    bytes: () => {
      fs.chmodSync(store.path, 0o600);
      const read = fs.readFileSync(store.path);
      return read;
    },
  };
}

describe.each(ARMS)('s114-m08: a credentials file that %s', (_arm, arm) => {
  it('refuses a write and leaves its bytes as they were, naming the file and the remedy', async () => {
    const { store, bytes } = await broken(arm);
    const before = (() => {
      const mode = fs.statSync(store.path).mode;
      fs.chmodSync(store.path, 0o600);
      const read = fs.readFileSync(store.path);
      fs.chmodSync(store.path, mode);
      return read;
    })();
    const write = store.upsertUserScopedKey('new-id', {
      key: 'cmk_new',
      label: 'new',
      issuedAt: '2026-12-03T00:00:00.000Z',
      lastUsedAt: '2026-12-03T00:00:00.000Z',
    });
    await expect(write).rejects.toBeInstanceOf(CredentialFileUnreadableError);
    await expect(write).rejects.toThrow(store.path);
    await expect(write).rejects.toThrow(REMEDY);
    // A read answers as signed out rather than failing, while the file is still unusable.
    expect(await store.listUserScopedKeys()).toEqual({});
    expect(bytes().equals(before)).toBe(true);
  });

  it('stops the device-code flow before its first request', async () => {
    const { store } = await broken(arm);
    const fetchImpl = jest.fn();
    await expect(
      runDeviceCodeFlow({
        baseUrl: process.env.RBOOK_DASHBOARD_URL!,
        credentialStore: store,
        fetchImpl: fetchImpl as never,
        prompter: () => undefined,
      })
    ).rejects.toBeInstanceOf(CredentialFileUnreadableError);
    expect(fetchImpl).not.toHaveBeenCalled();
    const login = await rbookAuth({ action: 'login' });
    expect(login.error?.code).toBe('CREDENTIALS_FILE_UNREADABLE');
    expect(login.error?.suggestion).toContain(REMEDY);
    expect(requests).toEqual([]);
  });

  it('stops login_init and login_complete before their requests', async () => {
    await broken(arm);
    const deviceCodeRequester = jest.fn();
    const tokenPoller = jest.fn();
    const init = await rbookAuth(
      { action: 'login_init' },
      { deviceCodeRequester: deviceCodeRequester as never }
    );
    const complete = await rbookAuth(
      { action: 'login_complete', deviceCode: 'device-code' },
      { tokenPoller: tokenPoller as never }
    );
    expect(init.error?.code).toBe('CREDENTIALS_FILE_UNREADABLE');
    expect(complete.error?.code).toBe('CREDENTIALS_FILE_UNREADABLE');
    expect(complete.error?.message).toContain('no key was requested');
    expect(deviceCodeRequester).not.toHaveBeenCalled();
    expect(tokenPoller).not.toHaveBeenCalled();
  });

  it('stops reissue at the top of its handler', async () => {
    await broken(arm);
    const userClientResolver = jest.fn();
    const projectIdReader = jest.fn();
    const result = await rbookAuth(
      { action: 'reissue', projectRoot: path.join(tmp, 'project') },
      {
        userClientResolver: userClientResolver as never,
        projectIdReader: projectIdReader as never,
      }
    );
    expect(result.error?.code).toBe('CREDENTIALS_FILE_UNREADABLE');
    expect(userClientResolver).not.toHaveBeenCalled();
    expect(projectIdReader).not.toHaveBeenCalled();
  });

  it("stops startup recovery before the reissue request, which would revoke the folder's old keys", async () => {
    const { store } = await broken(arm);
    const reissueProjectKey = jest.fn();
    const status = await recoverProjectKey({
      projectRoot: path.join(tmp, 'project'),
      projectId: '0f5f04b2-7e66-4390-a492-c2f5f8f1757f',
      client: { authenticatingKeyId: 'user-id', reissueProjectKey } as never,
      store,
    });
    expect(status).toMatchObject({ kind: 'reissue-failed' });
    expect((status as { error: string }).error).toContain(store.path);
    expect(reissueProjectKey).not.toHaveBeenCalled();
  });

  it('stops a registration a stored user key signs, the file made unusable after that key resolved', async () => {
    const store = await isolatedStore();
    fs.writeFileSync(store.path, VALID);
    const root = path.join(tmp, 'project');
    seedRbookDb(root, {
      projectId: 'project',
      projectName: 'Project',
      slug: 'project',
      owner: null,
    });
    const resolved = await DashboardClient.fromEnvForProject(root);
    expect(resolved.data?.keySource).toBe('user-scoped');
    expect(resolved.data?.client.authenticatingKeyId).toBe('user-id');
    // The owner check's /me comes after the key resolved and before the registration.
    onMe = () => {
      onMe = null;
      arm(store.path);
    };
    const result = await checkAndRegister(root, resolved.data!.client, 'user-scoped');
    expect(result?.error?.code).toBe('CREDENTIALS_FILE_UNREADABLE');
    expect(requests.filter((request) => request.includes('/register'))).toEqual([]);
  });
});

describe.each(ARMS)('s114-m08: a credentials file that %s, read', (_arm, arm) => {
  it('lists as signed out with a warning that names the file, and the startup check warns the same', async () => {
    const { store } = await broken(arm);
    // With no key readable, list answers as signed out: not configured, warning of the file.
    const listed = await rbookAuth({ action: 'list' });
    expect(listed.error?.code).toBe('DASHBOARD_NOT_CONFIGURED');
    expect(listed.warnings?.join(' ')).toContain(store.path);
    const lines: string[] = [];
    const startup = await runStartupCredentialCheck({ store, writer: (line) => lines.push(line) });
    expect(startup).toMatchObject({ warned: true, userScopedKeyCount: 0 });
    expect(lines.join('')).toContain(store.path);
  });
});

describe('s114-m08 (critic round 1): a credentials file that breaks after its check, before the save', () => {
  const ISSUED = 'issued-key-id';
  const breakFile = (store: CredentialStore) => () =>
    fs.writeFileSync(store.path, '{ "version": 1, "userScoped');
  const expectLostKey = (error: { message: string; suggestion?: string } | undefined) => {
    expect(error?.message).toContain(`reasonbook.ai issued key ${ISSUED}`);
    expect(error?.message).toContain('so the key was not saved');
    expect(error?.message).not.toContain('no key was requested');
    expect(error?.suggestion).toContain(`rbook_auth(action="revoke", keyId="${ISSUED}")`);
  };

  it("names the key login's device-code flow was issued", async () => {
    const store = await isolatedStore();
    fs.writeFileSync(store.path, VALID);
    const broke = breakFile(store);
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url.endsWith('/api/auth/device/code'))
        return new Response(
          JSON.stringify({
            deviceCode: 'device-code',
            userCode: 'USER-CODE',
            verificationUri: 'https://reasonbook.invalid/device',
            expiresIn: 600,
            interval: 1,
          }),
          { status: 200 }
        );
      broke();
      return new Response(JSON.stringify({ key: 'cmk_issued', keyId: ISSUED, label: 'issued' }), {
        status: 200,
      });
    };
    const login = await rbookAuth(
      { action: 'login' },
      {
        deviceCodeFlow: ((options: Parameters<typeof runDeviceCodeFlow>[0]) =>
          runDeviceCodeFlow({
            ...options,
            fetchImpl: fetchImpl as never,
            sleepFn: async () => undefined,
            prompter: () => undefined,
          })) as never,
      }
    );
    expect(login.error?.code).toBe('CREDENTIALS_FILE_UNREADABLE');
    expectLostKey(login.error);
  });

  it('names the key login_complete was issued', async () => {
    const store = await isolatedStore();
    fs.writeFileSync(store.path, VALID);
    const broke = breakFile(store);
    const tokenPoller = async () => {
      broke();
      return {
        status: 'approved' as const,
        key: 'cmk_issued',
        keyId: ISSUED,
        label: 'issued',
        intervalSeconds: 5,
      };
    };
    const complete = await rbookAuth(
      { action: 'login_complete', deviceCode: 'device-code' },
      { tokenPoller: tokenPoller as never }
    );
    expectLostKey(complete.error);
  });

  /** A user-key client whose reissue breaks the file and then answers with the issued key. */
  const reissuing = (store: CredentialStore) => ({
    authenticatingKeyId: 'user-id',
    reissueProjectKey: async () => {
      breakFile(store)();
      return { success: true, data: { key: 'cmk_issued', keyId: ISSUED, label: 'issued' } };
    },
  });

  it('names the key reissue was issued, trying no restore over the broken file', async () => {
    const store = await isolatedStore();
    fs.writeFileSync(store.path, VALID);
    const result = await rbookAuth(
      { action: 'reissue', projectRoot: path.join(tmp, 'project') },
      {
        userClientResolver: (async () => ({
          client: reissuing(store),
          keySource: 'user-scoped',
        })) as never,
        projectIdReader: async () => '0f5f04b2-7e66-4390-a492-c2f5f8f1757f',
      }
    );
    expect(result.error?.code).toBe('CREDENTIALS_FILE_UNREADABLE');
    expectLostKey(result.error);
  });

  it('names the key startup recovery was issued', async () => {
    const store = await isolatedStore();
    fs.writeFileSync(store.path, VALID);
    const status = await recoverProjectKey({
      projectRoot: path.join(tmp, 'project'),
      projectId: '0f5f04b2-7e66-4390-a492-c2f5f8f1757f',
      client: reissuing(store) as never,
      store,
    });
    expect(status.kind).toBe('issued-not-saved');
    expect((status as { error: CredentialFileUnreadableError }).error.message).toContain(
      `reasonbook.ai issued key ${ISSUED}`
    );
  });
});
