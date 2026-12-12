// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m07's real-store fire: a copy of this project's store, its dashboard id and flag removed, closed through
// ABOUTME: rbook_session under another account's key on a loopback double, registers nothing and stores the remedy.
import { afterEach, beforeEach, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { CredentialStore } from '../../../src/intelligence/credential-store';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { __drainCheckpointBackfill } from '../../../src/tools/rbook/checkpoint-backfill';
import { __resetDashboardUploadScheduler } from '../../../src/tools/rbook/dashboard-upload-scheduler';
import { requiresPrivateEvidence } from '../../helpers/public-mirror';
import { call } from '../../helpers/replica-fixture';
import { reidentifyRbookTestStore } from '../../helpers/seedRbookDb';

const PRIVATE = requiresPrivateEvidence({
  reason:
    "The guard's positive fire needs a temporary SQLite backup of the live project store, whose real owner and identity it reads.",
  paths: { liveDb: 'rbook/db/rbook.sqlite' },
});

const ENV = [
  'RBOOK_CONFIG_DIR',
  'RBOOK_CHECKPOINT_SYNC',
  'RBOOK_DASHBOARD_URL',
  'RBOOK_DASHBOARD_API_KEY',
  'RBOOK_AGENT_ROLE',
  'RBOOK_PROJECT_ROOT',
] as const;

PRIVATE.describe('s114-m07 real-store fire: no registration under the wrong account', () => {
  let tmp: string;
  let server: http.Server | undefined;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-owner-guard-live-copy-'));
  });
  afterEach(async () => {
    await __drainCheckpointBackfill();
    await __resetDashboardUploadScheduler();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    CredentialStore.resetInstance();
    ProjectGraphRegistry.resetInstance();
    RbookDetector.resetInstance();
    for (const key of ENV)
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("a copy of this project's store, closed under another account's key, registers nothing and keeps the remedy", async () => {
    const projectRoot = path.join(tmp, 'project');
    const dbPath = path.join(projectRoot, 'rbook/db/rbook.sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const live = new Database(PRIVATE.paths.liveDb, { readonly: true });
    try {
      await live.backup(dbPath);
    } finally {
      live.close();
    }
    process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
    delete process.env.RBOOK_CHECKPOINT_SYNC;
    delete process.env.RBOOK_AGENT_ROLE;
    delete process.env.RBOOK_PROJECT_ROOT;
    reidentifyRbookTestStore(projectRoot);
    CredentialStore.resetInstance();
    ProjectGraphRegistry.resetInstance();
    RbookDetector.resetInstance();
    // A store that names its owner and holds no dashboard registration: its id and flag removed.
    const db = new Database(dbPath);
    let owner: string;
    let projectId: string;
    let name: string;
    try {
      // The backup can inherit an active close session. Start a new session in the fixture.
      db.prepare(
        "UPDATE sessions SET status = 'completed', completed_at = ? WHERE status = 'active' AND implicit = 0"
      ).run(new Date().toISOString());
      db.prepare(
        "DELETE FROM metadata WHERE key IN ('dashboard_registered', 'dashboard_project_id', 'dashboard_project_name')"
      ).run();
      const value = (key: string) =>
        (
          db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as
            | { value: string }
            | undefined
        )?.value;
      owner = value('owner')!;
      projectId = value('project_id')!;
      name = value('project_name')!;
    } finally {
      db.close();
    }
    expect(owner).toEqual(expect.any(String));
    const graph = await ProjectGraphRegistry.create({
      configDir: process.env.RBOOK_CONFIG_DIR,
      ephemeralRoots: [],
    });
    graph.register({ project_id: projectId, store_path: projectRoot, name });

    const requests: string[] = [];
    server = http.createServer((req, res) => {
      requests.push(req.url ?? '');
      req.resume();
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/projects/me') {
        res.end(
          JSON.stringify({
            data: { user: { id: 'user-other', username: 'another-account' }, projects: [] },
          })
        );
        return;
      }
      if (req.url === '/api/projects/mine') {
        res.end(JSON.stringify({ data: { projects: [] } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Unexpected request' }));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    process.env.RBOOK_DASHBOARD_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.RBOOK_DASHBOARD_API_KEY = 'cmk_another_account';

    const started = await call('rbook_session', {
      action: 'start',
      type: 'custom',
      title: 'A close under another account',
      projectRoot,
    });
    expect(started.error).toBeUndefined();
    expect(started.success).toBe(true);
    const closed = await call('rbook_session', {
      action: 'complete',
      sessionId: started.data!.sessionId,
      summary: 'The close the guard refuses',
      projectRoot,
    });
    expect(closed.success).toBe(true);
    await __drainCheckpointBackfill();

    expect(requests.filter((url) => url.startsWith('/api/projects/register'))).toEqual([]);
    expect(requests).not.toContain('/api/sync/sqlite-backfill');
    const lastError = graph.readUploadState(projectId)?.lastError ?? '';
    expect(lastError).toContain(
      `Owner mismatch: this store names ${owner} as its owner and holds no dashboard registration, and the signed-in account is another-account.`
    );
    expect(lastError).toContain(`Sign in as ${owner} with rbook_auth(action="login_init")`);
  }, 120_000);
});
