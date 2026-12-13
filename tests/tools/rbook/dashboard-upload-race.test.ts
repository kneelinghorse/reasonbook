// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Loopback checks for changed owners, live sources and settings during whole-store sends.
// ABOUTME: Count admitted bodies and check registration, cancellation and auth outcomes.

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { CredentialStore } from '../../../src/intelligence/credential-store';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { withUploadLease } from '../../../src/tools/rbook/dashboard-upload';
import { attemptDashboardUpload } from '../../../src/tools/rbook/dashboard-upload-attempt';
import { seedRbookDb } from '../../helpers/seedRbookDb';

describe('upload owner reconciliation races', () => {
  let root: string;
  let dbPath: string;
  let server: http.Server;
  let listings: Array<{
    id?: string;
    slug?: string;
    siblingId?: string;
    user?: string;
    status?: number;
    retryAfter?: string;
  }>;
  let graph: ProjectGraphRegistry;
  let gets: number;
  let posts: number;
  let bodies: Array<{ url: string; witness: boolean }>;
  let duringRegistration: (() => void) | undefined;
  let duringSync: (() => void) | undefined;
  let duringListing: ((auth: string | undefined) => void) | undefined;
  function disable(): void {
    fs.writeFileSync(
      path.join(path.dirname(dbPath), 'dashboard-uploads.off'),
      'Reasonbook dashboard uploads off\n'
    );
  }
  function unregistered(): void {
    const db = new Database(dbPath);
    db.exec(
      "DELETE FROM metadata WHERE key IN ('dashboard_registered', 'dashboard_project_id', 'dashboard_slug')"
    );
    db.close();
    listings = [{}];
  }
  const env = { ...process.env };
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-upload-race-'));
    dbPath = seedRbookDb(root, {
      projectId: 'race-test',
      projectName: 'Race Test',
      slug: 'race-test',
      owner: 'tester',
      dashboardProjectId: 'original-id',
      rbookAddress: 'rbook://tester/race-test',
    });
    const db = new Database(dbPath);
    db.prepare("INSERT INTO metadata(key,value) VALUES ('dashboard_registered','true')").run();
    db.prepare("INSERT INTO metadata(key,value) VALUES ('witness','race-private-record')").run();
    db.close();
    ProjectGraphRegistry.resetInstance();
    process.env.RBOOK_CONFIG_DIR = path.join(root, 'config');
    graph = await ProjectGraphRegistry.create({
      configDir: process.env.RBOOK_CONFIG_DIR,
      ephemeralRoots: [],
    });
    graph.register({ project_id: 'race-test', store_path: root, name: 'Race Test' });
    CredentialStore.resetInstance();
    listings = [{ id: 'original-id' }, { id: 'original-id' }];
    gets = 0;
    posts = 0;
    bodies = [];
    duringRegistration = undefined;
    duringSync = undefined;
    duringListing = undefined;
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        bodies.push({
          url: req.url!,
          witness: Buffer.concat(chunks).includes('race-private-record'),
        });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/projects/me') {
          duringListing?.(req.headers.authorization);
          const answer = listings[Math.min(gets++, listings.length - 1)];
          res.statusCode = answer.status ?? 200;
          if (answer.retryAfter) res.setHeader('Retry-After', answer.retryAfter);
          res.end(
            JSON.stringify(
              answer.status
                ? { success: false, error: 'temporarily unavailable' }
                : {
                    data: {
                      user: { id: 'user', username: answer.user ?? 'tester' },
                      projects: answer.id
                        ? [
                            {
                              id: answer.id,
                              slug: answer.slug ?? 'race-test',
                              name: answer.slug ? 'New Name' : 'Race Test',
                              isOwner: true,
                              owner: answer.user ?? 'tester',
                            },
                            ...(answer.siblingId
                              ? [
                                  {
                                    id: answer.siblingId,
                                    slug: 'race-test',
                                    name: 'Race Test',
                                    isOwner: true,
                                    owner: answer.user ?? 'tester',
                                  },
                                ]
                              : []),
                          ]
                        : [],
                    },
                  }
            )
          );
        } else {
          posts += 1;
          if (req.url === '/api/projects/register-new') {
            duringRegistration?.();
            res.end(
              JSON.stringify({
                data: { slug: 'race-test', projectId: 'new-id', reregistered: false },
              })
            );
            return;
          }
          duringSync?.();
          res.end(
            JSON.stringify({ data: { success: true, counts: {}, errors: [], durationMs: 1 } })
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.RBOOK_DASHBOARD_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.RBOOK_DASHBOARD_API_KEY = 'race-key';
    delete process.env.RBOOK_PROJECT_ROOT;
    delete process.env.RBOOK_AGENT_ROLE;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    CredentialStore.resetInstance();
    ProjectGraphRegistry.resetInstance();
    RbookDetector.resetInstance();
    process.env = { ...env };
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('stops before an auth recovery probe when off arrives with the first 401', async () => {
    listings = [{ status: 401 }];
    duringListing = disable;
    await expect(attemptDashboardUpload(root, true)).rejects.toMatchObject({
      code: 'PROJECT_UPLOAD_OFF',
    });
    expect(gets).toBe(1);
    expect(posts).toBe(0);
  });

  it('a confirming user key cannot switch to a new database at the original path', async () => {
    delete process.env.RBOOK_DASHBOARD_API_KEY;
    const credentials = await CredentialStore.create();
    const now = new Date().toISOString();
    const record = { label: 'test', issuedAt: now, lastUsedAt: now };
    await credentials.upsertUserScopedKey('parent', { ...record, key: 'user-key' });
    await credentials.upsertProjectKey(root, {
      ...record,
      key: 'project-key',
      keyId: 'project',
      parentKeyId: 'parent',
    });
    listings = [{ status: 401 }, { status: 401 }, {}];
    const seen: Array<string | undefined> = [];
    duringListing = (auth) => {
      seen.push(auth);
      if (auth === 'Bearer user-key') {
        fs.renameSync(dbPath, dbPath + '.previous');
        fs.copyFileSync(dbPath + '.previous', dbPath);
      }
    };
    await expect(attemptDashboardUpload(root, true)).rejects.toMatchObject({
      code: 'UPLOAD_POLICY_UNAVAILABLE',
    });
    expect(seen).toEqual(['Bearer project-key', 'Bearer project-key', 'Bearer user-key']);
    expect(posts).toBe(0);
  });

  it('off cannot undo the success of an already admitted sync', async () => {
    duringSync = disable;
    expect((await attemptDashboardUpload(root, true)).outcome.success).toBe(true);
    expect(posts).toBe(1);
    await expect(attemptDashboardUpload(root, true)).rejects.toMatchObject({
      code: 'PROJECT_UPLOAD_OFF',
    });
    expect(posts).toBe(1);
  });

  it.each([
    ['register', 'off'],
    ['sync', 'off'],
    ['register', 'replacement'],
    ['sync', 'replacement'],
  ])('withholds the %s backup after %s during copying', async (endpoint, change) => {
    if (endpoint === 'register') unregistered();
    const backup = Database.prototype.backup;
    const copying = jest.spyOn(Database.prototype, 'backup').mockImplementationOnce(async function (
      this: Database.Database,
      file
    ) {
      const copied = await backup.call(this, file);
      if (change === 'off') disable();
      else {
        fs.renameSync(dbPath, dbPath + '.previous');
        fs.copyFileSync(file, dbPath);
      }
      return copied;
    });
    const code = change === 'off' ? 'PROJECT_UPLOAD_OFF' : 'UPLOAD_POLICY_UNAVAILABLE';
    await expect(attemptDashboardUpload(root, true)).rejects.toMatchObject({ code });
    expect(copying).toHaveBeenCalledTimes(1);
    expect(posts).toBe(0);
    expect(bodies.some((request) => request.witness)).toBe(false);
  });

  it.each(['register', 'sync'])(
    'checks the live policy again after preparing the %s body',
    async (endpoint) => {
      if (endpoint === 'register') unregistered();
      const append = FormData.prototype.append;
      const preparing = jest.spyOn(FormData.prototype, 'append').mockImplementation(function (
        this: FormData,
        ...args
      ) {
        Reflect.apply(append, this, args);
        if (args[0] === (endpoint === 'register' ? 'localDbPath' : 'projectSlug')) disable();
      });
      await expect(attemptDashboardUpload(root, true)).rejects.toMatchObject({
        code: 'PROJECT_UPLOAD_OFF',
      });
      expect(preparing).toHaveBeenCalled();
      expect(posts).toBe(0);
      expect(bodies.some((request) => request.witness)).toBe(false);
    }
  );

  it('preserves a real registration but reports the withheld follow-up sync when off races its answer', async () => {
    unregistered();
    duringRegistration = disable;
    const logs = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(
      withUploadLease(
        root,
        true,
        async (source) => (await attemptDashboardUpload(root, true, undefined, source)).outcome
      )
    ).rejects.toMatchObject({ code: 'PROJECT_UPLOAD_OFF' });
    expect(graph.readUploadState('race-test')).toMatchObject({
      leaseToken: null,
      explicitGeneration: 1,
      firstOwedAt: expect.any(Number),
      lastOutcome: null,
      lastSyncedAt: null,
      lastAttemptAt: null,
      failureCount: 0,
    });
    expect(bodies.filter((request) => request.witness)).toEqual([
      { url: '/api/projects/register-new', witness: true },
    ]);
    expect(posts).toBe(1);
    const diagnostic = logs.mock.calls.map(([line]) => line).join('\n');
    expect(diagnostic).toContain('Auto-registered project');
    expect(diagnostic).toContain('sync withheld');
    const db = new Database(dbPath, { readonly: true });
    try {
      const read = db.prepare('SELECT value FROM metadata WHERE key=?').pluck();
      expect(read.get('dashboard_registered')).toBe('true');
      expect(read.get('dashboard_project_id')).toBe('new-id');
      expect(read.get('dashboard_slug')).toBe('race-test');
    } finally {
      db.close();
    }
  });

  it.each([false, true])(
    'blocks a replacement seen on the second listing (manual destination=%s)',
    async (manual) => {
      listings[1] = { id: 'replacement-id' };
      const result = await attemptDashboardUpload(
        root,
        true,
        manual
          ? { sqlitePath: dbPath, projectSlug: 'race-test', expectedSlug: 'race-test' }
          : undefined
      );
      expect(result.outcome).toMatchObject({ success: false, pauseReason: 'replaced' });
      expect(posts).toBe(0);
      const db = new Database(dbPath, { readonly: true });
      try {
        expect(
          db.prepare("SELECT value FROM metadata WHERE key='dashboard_project_id'").get()
        ).toEqual({ value: 'original-id' });
      } finally {
        db.close();
      }
    }
  );

  it.each([{ status: 503 }, { id: 'replacement-id', user: 'another-account' }])(
    'stops on a second-listing safety error without a terminal hold: %j',
    async (second) => {
      listings[1] = second;
      const result = await attemptDashboardUpload(root, true, {
        sqlitePath: dbPath,
        projectSlug: 'race-test',
        expectedSlug: 'race-test',
      });
      expect(result.outcome.success).toBe(false);
      expect(result.outcome.pauseReason).toBeUndefined();
      expect(result.error).toBeDefined();
      expect(posts).toBe(0);
    }
  );

  it('keeps the first Retry-After when the fresh authentication check succeeds', async () => {
    listings[0] = { status: 401, retryAfter: '3600' };
    const result = await attemptDashboardUpload(root, true);
    expect(result.outcome).toMatchObject({
      success: false,
      pauseReason: null,
      retryAfterMs: 3_600_000,
    });
    expect(posts).toBe(0);
    expect(gets).toBe(2);
  });

  it.each(['ABORT', 'IGNORE'])(
    'sends nothing when a %s trigger keeps the old slug now held by a sibling',
    async (action) => {
      listings = [{ id: 'original-id', slug: 'new-name', siblingId: 'sibling-id' }];
      const db = new Database(dbPath);
      try {
        db.exec(`CREATE TRIGGER reject_destination BEFORE UPDATE ON metadata
        WHEN OLD.key = 'dashboard_slug'
        BEGIN SELECT RAISE(${action === 'ABORT' ? "ABORT, 'destination write rejected'" : 'IGNORE'}); END`);
        const result = await attemptDashboardUpload(root, true, {
          sqlitePath: dbPath,
          projectSlug: 'race-test',
          expectedSlug: 'race-test',
        });
        expect(result.outcome.success).toBe(false);
        expect(result.outcome.pauseReason).toBeUndefined();
        expect(result.error?.code).toBe('DASHBOARD_DESTINATION_NOT_SAVED');
        expect(posts).toBe(0);
        expect(db.prepare("SELECT value FROM metadata WHERE key='dashboard_slug'").get()).toEqual({
          value: 'race-test',
        });
      } finally {
        db.close();
      }
    }
  );

  it('keeps an unrelated metadata warning nonfatal after the fresh destination is saved', async () => {
    listings = [{ id: 'original-id', slug: 'new-name', siblingId: 'sibling-id' }];
    const db = new Database(dbPath);
    const logs: string[] = [];
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      logs.push(String(chunk));
      return true;
    });
    try {
      db.exec(`CREATE TRIGGER reject_username BEFORE INSERT ON metadata
        WHEN NEW.key = 'dashboard_username'
        BEGIN SELECT RAISE(ABORT, 'username write rejected'); END`);
      const result = await attemptDashboardUpload(root, true);
      expect(result.outcome.success).toBe(true);
      expect(posts).toBe(1);
      expect(db.prepare("SELECT value FROM metadata WHERE key='dashboard_slug'").get()).toEqual({
        value: 'new-name',
      });
      expect(logs.join('\n')).toContain('metadata.dashboard_username failed:');
    } finally {
      db.close();
    }
  });
});
