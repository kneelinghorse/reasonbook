// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Fresh stores register through an atomic create-only dashboard route, never a name-based purge.
// ABOUTME: Real SQLite uploads and optional RBOOK_UPLOAD_FIXTURE copies verify refusal without id adoption.

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import {
  buildMissionProtocolContext,
  executeMissionProtocolTool,
  registerToolHandlers,
} from '../../../src/index';
import { DashboardClient } from '../../../src/tools/rbook/dashboard-client';
import { requireUploadSource } from '../../../src/tools/rbook/dashboard-upload-policy';
import { uploadFailure } from '../../../src/tools/rbook/dashboard-upload-attempt';
import { formatUploadNotice } from '../../../src/tools/rbook/dashboard-upload-notice';
import { checkAndRegister, markRegistered } from '../../../src/tools/rbook/checkpoint-registration';
import {
  attemptDashboardUpload,
  uploadFailure as storedOutcome,
} from '../../../src/tools/rbook/dashboard-upload-attempt';
import { inspectUploadOwner } from '../../../src/tools/rbook/dashboard-upload-auth';
import { triggerCheckpointBackfill } from '../../../src/tools/rbook/checkpoint-backfill';
import { rbookDbBackfill } from '../../../src/tools/rbook/rbook-db-backfill';
import { resolveAndPersistOwner } from '../../../src/tools/rbook/owner-resolution';
import { withClientAsync } from '../../../src/tools/rbook/client';
import { seedLegacyMigrationStore } from '../../helpers/legacyMigrationStore';
import { __drainCheckpointBackfill } from '../../../src/tools/rbook/checkpoint-backfill';
import { __resetDashboardUploadScheduler } from '../../../src/tools/rbook/dashboard-upload-scheduler';
import { CredentialStore } from '../../../src/intelligence/credential-store';
import { LEGACY } from '../../../src/intelligence/legacy-compat';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { seedRbookDb } from '../../helpers/seedRbookDb';
import { call } from '../../helpers/replica-fixture';

interface RemoteProject {
  id: string;
  projectName: string;
  slug: string;
  archived: boolean;
  /** Absent when the listing leaves the field out (#907: an absent isOwner is not owned). */
  isOwner?: boolean;
  snapshot: Buffer;
}
interface LocalProject {
  root: string;
  file: string;
  id: string;
}
const toolText = (result: Awaited<ReturnType<Client['callTool']>>): string =>
  result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
let tmp: string;
let server: http.Server;
let client: DashboardClient;
let projects: RemoteProject[];
let requests: string[];
let received: Array<{ method: string | undefined; url: string; authorization: string | undefined }>;
/** Every sync the double received: the slug it targets and the store bytes it carried (critic A, F6). */
let syncs: Array<{ slug: string; snapshot: Buffer; accepted: boolean }>;
/**
 * The record the stored project key ('project-key') belongs to, or null for any. As the dashboard
 * does (4227aa6, key-scope.ts), a sync signed by it for another record is refused with a 403.
 */
let projectKeyScope: string | null;
let purges: number;
let missingCreateRoute: boolean;
let mineStatus: number;
let vetoAtListing: string | undefined;
/** s114-m07: who /me says is signed in (null: no user), and its status. */
let meUser: string | null;
let meStatus: number;
let meOverride: object | undefined;
/** s114-m07: what a sync answers with in data.errors (next step 937, T1). */
let syncErrors: string[];
/** s114-m07: slugs of projects deleted on the dashboard, whose syncs answer 410 until re-created. */
let deletedSlugs: Set<string>;
/** s114-m07 round 1: every request signed by the folder's project key answers 401, as a dead key does. */
let deadProjectKey: boolean;
let handlerErrors: unknown[];
let graph: ProjectGraphRegistry;
const envKeys = [
  'RBOOK_CONFIG_DIR',
  'RBOOK_CHECKPOINT_SYNC',
  'RBOOK_DASHBOARD_URL',
  'RBOOK_DASHBOARD_API_KEY',
  'RBOOK_AGENT_ROLE',
  'RBOOK_PROJECT_ROOT',
] as const;
let saved: Record<string, string | undefined>;

function remote(name: string, fields: Partial<RemoteProject> = {}): RemoteProject {
  const project = {
    id: randomUUID(),
    projectName: name,
    slug: name.toLowerCase().replace(/\s+/g, '-'),
    archived: false,
    isOwner: true,
    snapshot: Buffer.from('incumbent record must survive'),
    ...fields,
  };
  projects.push(project);
  return project;
}

function multipart(body: Buffer, contentType: string): { name: string; snapshot: Buffer } {
  const boundary = /boundary=(.+)$/.exec(contentType)![1];
  const field = body.indexOf(Buffer.from('name="projectName"\r\n\r\n'));
  const start = field + Buffer.byteLength('name="projectName"\r\n\r\n');
  const end = body.indexOf(Buffer.from(`\r\n--${boundary}`), start);
  const sqliteStart = body.indexOf(Buffer.from('SQLite format 3\0'));
  const sqliteEnd = body.indexOf(Buffer.from(`\r\n--${boundary}`), sqliteStart);
  if (field < 0 || sqliteStart < 0 || end < start || sqliteEnd < sqliteStart)
    throw new Error('Registration did not contain a name and a real SQLite upload.');
  return {
    name: body.subarray(start, end).toString().trim(),
    snapshot: body.subarray(sqliteStart, sqliteEnd),
  };
}

/** The slug a sync targets and the SQLite bytes it carries. */
function syncUpload(body: Buffer, contentType: string): { slug: string; snapshot: Buffer } {
  const boundary = /boundary=(.+)$/.exec(contentType)![1];
  const field = Buffer.from('name="projectSlug"\r\n\r\n');
  const start = body.indexOf(field) + field.length;
  const end = body.indexOf(Buffer.from(`\r\n--${boundary}`), start);
  const sqliteStart = body.indexOf(Buffer.from('SQLite format 3\0'));
  const sqliteEnd = body.indexOf(Buffer.from(`\r\n--${boundary}`), sqliteStart);
  if (start < field.length || end < start || sqliteStart < 0 || sqliteEnd < sqliteStart)
    throw new Error('A sync did not carry a slug and a real SQLite upload.');
  return {
    slug: body.subarray(start, end).toString().trim(),
    snapshot: body.subarray(sqliteStart, sqliteEnd),
  };
}

/** The registration_witness row of the store bytes a request carried: which folder they came from. */
function witness(snapshot: Buffer): string {
  const file = path.join(tmp, `witness-${randomUUID()}.sqlite`);
  fs.writeFileSync(file, snapshot);
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare('SELECT value FROM registration_witness').pluck().get() as string;
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-register-new-'));
  process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
  delete process.env.RBOOK_CHECKPOINT_SYNC;
  delete process.env.RBOOK_AGENT_ROLE;
  delete process.env.RBOOK_PROJECT_ROOT;
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  CredentialStore.resetInstance();
  graph = await ProjectGraphRegistry.create({
    configDir: process.env.RBOOK_CONFIG_DIR,
    ephemeralRoots: [],
  });
  projects = [];
  requests = [];
  received = [];
  syncs = [];
  projectKeyScope = null;
  purges = 0;
  missingCreateRoute = false;
  mineStatus = 200;
  vetoAtListing = undefined;
  meUser = 'tester';
  meStatus = 200;
  meOverride = undefined;
  syncErrors = [];
  deletedSlugs = new Set();
  deadProjectKey = false;
  handlerErrors = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const url = req.url ?? '';
        requests.push(url);
        received.push({ method: req.method, url, authorization: req.headers.authorization });
        res.setHeader('Content-Type', 'application/json');
        const answer = (status: number, data: unknown) => {
          res.statusCode = status;
          res.end(JSON.stringify(data));
        };
        if (deadProjectKey && req.headers.authorization === 'Bearer project-key') {
          answer(401, { success: false, error: 'Invalid API key' });
          return;
        }
        if (url === '/api/projects/me') {
          if (meStatus !== 200) {
            answer(meStatus, { success: false, error: `The account answer failed (${meStatus}).` });
            return;
          }
          answer(
            200,
            meOverride ?? {
              data: {
                ...(meUser === null ? {} : { user: { id: `user-${meUser}`, username: meUser } }),
                projects: projects
                  .filter((p) => !p.archived)
                  .map((p) => ({
                    id: p.id,
                    name: p.projectName,
                    slug: p.slug,
                    isOwner: p.isOwner,
                    owner: p.isOwner ? 'tester' : 'another-owner',
                  })),
              },
            }
          );
          return;
        }
        if (url === '/api/projects/mine') {
          if (vetoAtListing) {
            fs.writeFileSync(vetoAtListing, 'Reasonbook dashboard uploads off\n');
            answer(400, {
              error: 'Project not listed',
              hint: 'Delete the old project and close again.',
            });
            return;
          }
          answer(mineStatus, {
            data: {
              projects: projects
                .filter((p) => p.isOwner)
                .map((p) => ({ id: p.id, name: p.projectName, slug: p.slug })),
            },
          });
          return;
        }
        if (url === '/api/sync/sqlite-backfill') {
          const sync = syncUpload(Buffer.concat(chunks), String(req.headers['content-type']));
          const target = projects.find((p) => p.slug === sync.slug);
          if (
            req.headers.authorization === 'Bearer project-key' &&
            projectKeyScope !== null &&
            target?.id !== projectKeyScope
          ) {
            syncs.push({ ...sync, accepted: false });
            answer(403, {
              success: false,
              error:
                "This key belongs to another project; use that project's key, or your machine's user key.",
            });
            return;
          }
          if (deletedSlugs.has(sync.slug)) {
            syncs.push({ ...sync, accepted: false });
            answer(410, {
              success: false,
              error: 'This project was deleted on reasonbook.ai. Create it again to sync it.',
              code: 'PROJECT_DELETED',
            });
            return;
          }
          // An accepted sync replaces the record's contents, so a test can see whose bytes it holds.
          if (target) target.snapshot = sync.snapshot;
          syncs.push({ ...sync, accepted: true });
          answer(200, { data: { success: true, counts: {}, errors: syncErrors, durationMs: 1 } });
          return;
        }
        if (url !== '/api/projects/register-new' && url !== '/api/projects/register') {
          answer(404, { error: 'Unexpected request' });
          return;
        }
        if (url === '/api/projects/register-new' && missingCreateRoute) {
          answer(404, { error: 'This older dashboard has no create-only route' });
          return;
        }
        const upload = multipart(Buffer.concat(chunks), String(req.headers['content-type']));
        const existing = projects.find((p) => p.isOwner && p.projectName === upload.name);
        if (url === '/api/projects/register') purges += 1;
        if (existing && url === '/api/projects/register-new') {
          answer(409, {
            success: false,
            error: {
              code: 'PROJECT_NAME_CONFLICT',
              message: `You already own "${existing.projectName}".`,
              existingProject: {
                id: existing.id,
                projectName: existing.projectName,
                slug: existing.slug,
                archived: existing.archived,
              },
            },
          });
          return;
        }
        // This synchronous check/insert models the dashboard's unique owner/name transaction.
        // The legacy branch deliberately overwrites, so accidental fallback destroys the witness.
        const slug = upload.name.toLowerCase().replace(/\s+/g, '-');
        const created =
          existing ??
          remote(upload.name, {
            slug: projects.some((p) => p.isOwner && p.slug === slug) ? `${slug}-2` : slug,
          });
        created.snapshot = upload.snapshot;
        deletedSlugs.delete(created.slug);
        answer(201, {
          success: true,
          data: {
            projectId: created.id,
            slug: created.slug,
            reregistered: Boolean(existing),
          },
        });
      } catch (error) {
        handlerErrors.push(error);
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(error) }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.RBOOK_DASHBOARD_URL = baseUrl;
  process.env.RBOOK_DASHBOARD_API_KEY = 'cmk_loopback';
  client = new DashboardClient({ baseUrl, apiKey: 'cmk_loopback' });
});

afterEach(async () => {
  await __drainCheckpointBackfill();
  await __resetDashboardUploadScheduler();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  CredentialStore.resetInstance();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const key of envKeys)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  expect(handlerErrors).toEqual([]);
});

async function local(folder: string, name = 'Same Name'): Promise<LocalProject> {
  const root = path.join(tmp, folder);
  const id = randomUUID();
  const file = seedRbookDb(root, { projectId: id, projectName: name });
  if (process.env.RBOOK_UPLOAD_FIXTURE) {
    fs.rmSync(file);
    const original = new Database(process.env.RBOOK_UPLOAD_FIXTURE, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      await original.backup(file);
    } finally {
      original.close();
    }
  }
  const db = new Database(file);
  try {
    db.exec(
      "DELETE FROM metadata WHERE key IN ('dashboard_registered','dashboard_project_id','dashboard_slug','dashboard_project_name','owner','dashboard_username')"
    );
    const upsert = db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)');
    upsert.run('project_id', id);
    upsert.run('project_name', name);
    const row = db.prepare("SELECT content FROM contexts WHERE id='project_identity'").get() as {
      content: string;
    };
    db.prepare("UPDATE contexts SET content=? WHERE id='project_identity'").run(
      JSON.stringify({
        ...JSON.parse(row.content),
        project_id: id,
        project_name: name,
        [LEGACY.identityAddressKey]: '',
      })
    );
    db.exec('CREATE TABLE IF NOT EXISTS registration_witness(value TEXT)');
    db.prepare('INSERT INTO registration_witness VALUES (?)').run(folder);
  } finally {
    db.close();
  }
  graph.register({ project_id: id, store_path: root, name });
  return { root, file, id };
}

function metadata(project: LocalProject): Record<string, string> {
  const db = new Database(project.file, { readonly: true });
  try {
    return Object.fromEntries(
      (
        db.prepare('SELECT key,value FROM metadata').all() as Array<{ key: string; value: string }>
      ).map((r) => [r.key, r.value])
    );
  } finally {
    db.close();
  }
}

function assertUnregistered(project: LocalProject): void {
  const rows = metadata(project);
  expect(rows.dashboard_registered).toBeUndefined();
  expect(rows.dashboard_project_id).toBeUndefined();
  expect(rows.project_id).toBe(project.id);
  expect(purges).toBe(0);
  expect(requests).not.toContain('/api/projects/register');
}

it.each([false, true])(
  'refuses an owned exact name (archived=%s) without adopting or purging it',
  async (archived) => {
    const incumbent = remote('Same Name', { archived });
    const before = Buffer.from(incumbent.snapshot);
    const project = await local('new-copy');
    expect(process.env.RBOOK_CHECKPOINT_SYNC).toBeUndefined();
    const result = await checkAndRegister(project.root, client, 'legacy-env');
    expect(result?.error?.code).toBe('PROJECT_NAME_CONFLICT');
    expect(result?.error?.message).toContain('Same Name');
    expect(result?.error?.currentState).toMatchObject({
      existingProject: {
        id: incumbent.id,
        projectName: 'Same Name',
        slug: incumbent.slug,
        archived,
      },
    });
    expect(result?.error?.suggestion).toMatch(/rbook_project\(action="init"/);
    expect(result?.error?.suggestion).toMatch(/delete[\s\S]*close again/i);
    expect(result?.error?.suggestion).toMatch(/old cop[\s\S]*stop/i);
    expect(result?.error?.suggestion).toMatch(/SSH[\s\S]*owner[\s\S]*join/i);
    expect(result?.error?.suggestion).toContain('reasonbook copy --to');
    expect(result?.error?.suggestion).toContain('remoteRoot="<copied project folder>"');
    expect(result?.error?.suggestion).toMatch(/shared[\s\S]*join|join[\s\S]*shared/i);
    expect(result?.error?.suggestion).toContain('rbook_project(action="join", via="dashboard"');
    expect(result?.projectSlug).toBeNull();
    assertUnregistered(project);
    expect(incumbent.snapshot).toEqual(before);
    expect(requests).toContain('/api/projects/register-new');
  }
);

it.each(['shared-with', 'case-distinct'])(
  'does not mistake a %s name for an owned exact collision',
  async (kind) => {
    const incumbent = remote(kind === 'case-distinct' ? 'same name' : 'Same Name', {
      isOwner: kind !== 'shared-with',
    });
    const before = Buffer.from(incumbent.snapshot);
    const project = await local('different-record');
    const result = await checkAndRegister(project.root, client, 'legacy-env');
    expect(result?.error).toBeUndefined();
    expect(metadata(project).dashboard_registered).toBe('true');
    expect(metadata(project).dashboard_project_id).not.toBe(incumbent.id);
    expect(result?.expectedSlug).toBe(result?.projectSlug);
    expect(incumbent.snapshot).toEqual(before);
    expect(purges).toBe(0);
    expect(requests).toContain('/api/projects/register-new');
  }
);

it('two fresh stores racing for one name yield one winner whose uploaded record survives', async () => {
  const stores = await Promise.all([local('first'), local('second')]);
  const results = await Promise.all(
    stores.map((p) => checkAndRegister(p.root, client, 'legacy-env'))
  );
  expect(results.filter((r) => r?.error?.code === 'PROJECT_NAME_CONFLICT')).toHaveLength(1);
  expect(results.filter((r) => r?.projectSlug && !r.error)).toHaveLength(1);
  expect(projects).toHaveLength(1);
  const winner = stores.find((p) => metadata(p).dashboard_project_id === projects[0]!.id)!;
  const loser = stores.find((p) => p !== winner)!;
  expect(winner).toBeDefined();
  assertUnregistered(loser);
  const uploadedFile = path.join(tmp, 'winner.sqlite');
  fs.writeFileSync(uploadedFile, projects[0]!.snapshot);
  const uploaded = new Database(uploadedFile, { readonly: true });
  try {
    expect(uploaded.prepare('SELECT value FROM registration_witness').pluck().get()).toBe(
      path.basename(winner.root)
    );
  } finally {
    uploaded.close();
  }
  expect(requests.filter((url) => url === '/api/projects/register-new')).toHaveLength(2);
});

it('an older dashboard refusing the create-only route never causes a legacy registration fallback', async () => {
  missingCreateRoute = true;
  const project = await local('older-dashboard');
  const result = await client.registerProject({
    source: requireUploadSource(project.root),
    projectName: 'Same Name',
    sqlitePath: project.file,
  });
  expect(result.success).toBe(false);
  expect(result.error?.currentState).toMatchObject({ httpStatus: 404 });
  expect(requests).toEqual(['/api/projects/register-new']);
  expect(projects).toHaveLength(0);
  assertUnregistered(project);
});

it('an explicit MCP session close records its local completion while refusing a conflicting first upload', async () => {
  const incumbent = remote('Same Name');
  const before = Buffer.from(incumbent.snapshot);
  const project = await local('mcp-close');
  const started = await call('rbook_session', {
    action: 'start',
    type: 'custom',
    title: 'First upload',
    projectRoot: project.root,
  });
  expect(started.success).toBe(true);
  const closed = await call('rbook_session', {
    action: 'complete',
    sessionId: started.data!.sessionId,
    summary: 'Keep this record separate',
    projectRoot: project.root,
  });
  expect(closed.success).toBe(true);
  await __drainCheckpointBackfill();
  expect(requests).toContain('/api/projects/register-new');
  expect(requests).not.toContain('/api/sync/sqlite-backfill');
  assertUnregistered(project);
  expect(graph.readUploadState(project.id)?.lastError).toContain('Same Name');
  expect(incumbent.snapshot).toEqual(before);
});

it.each([
  [
    'PROJECT_NAME_CONFLICT',
    'Rename this project with rbook_project(action="init", projectRoot="<project folder>", projectName="<different name>"). ' +
      'If the old copy is gone, delete the old project on the dashboard, then close again; old copies stop uploading. ' +
      'If the existing record is shared and reachable, remove only this fresh store, then join the existing shared record with ' +
      'rbook_project(action="join", via="dashboard", projectRoot="<empty project folder>", project="<shared rbook:// address>").',
  ],
  // s109-m04 (round 3, NEW-2): the project-key and name refusals keep their remedies too.
  [
    'REGISTRATION_NEEDS_USER_KEY',
    'Sign in with rbook_auth(action="login_init"), then login_complete. Then revoke this folder\'s project key with rbook_auth(action="revoke", projectRoot="<project folder>") and close again.',
  ],
  [
    'DASHBOARD_NAME_MISMATCH',
    'If this store is "mainsail", give it that name with rbook_project(action="init", projectRoot="<project folder>", projectName="mainsail") and close again.',
  ],
  [
    'DASHBOARD_PROJECT_ALREADY_EXISTS',
    "Close again with this folder's project key. If the record is archived, restore it on reasonbook.ai first, or delete it there to register anew.",
  ],
])(
  'keeps the %s remedy visible after persisting the failed upload and rendering its notice',
  async (code, suggestion) => {
    const project = await local('conflict-notice');
    const error = {
      code,
      message: 'Registration refused: You already own "Same Name". Nothing was uploaded.',
      suggestion,
    };
    const outcome = await uploadFailure(project.root, error);
    graph.markUploadOwed(project.id, Date.now(), true);
    const lease = graph.claimUpload(project.id, true)!;
    expect(lease).toBeTruthy();
    expect(graph.finishUpload(project.id, lease, outcome)).toBe(true);
    const notice = formatUploadNotice(graph.readUploadState(project.id)!);
    expect(notice).toContain(error.message);
    expect(notice).toContain(error.suggestion);
  }
);

function known(project: LocalProject, incumbent: Pick<RemoteProject, 'id' | 'slug'>): void {
  const db = new Database(project.file);
  try {
    const upsert = db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)');
    upsert.run('dashboard_project_id', incumbent.id);
    upsert.run('dashboard_slug', incumbent.slug);
    upsert.run('owner', 'tester');
    upsert.run('dashboard_username', 'tester');
  } finally {
    db.close();
  }
}
const registrations = (): string[] =>
  requests.filter(
    (url) => url === '/api/projects/register-new' || url === '/api/projects/register'
  );
/** The project's own credentials: a stored project-scoped key for this folder, which signs its closes. */
async function useProjectKey(root: string): Promise<void> {
  delete process.env.RBOOK_DASHBOARD_API_KEY;
  const store = await CredentialStore.create();
  const issuedAt = new Date(Date.now() - 1000).toISOString();
  await store.upsertUserScopedKey('parent', {
    key: 'owner-key',
    label: 'test',
    issuedAt,
    lastUsedAt: issuedAt,
  });
  await store.upsertProjectKey(root, {
    key: 'project-key',
    keyId: 'project',
    parentKeyId: 'parent',
    label: 'test',
    issuedAt,
    lastUsedAt: issuedAt,
  });
}
async function closeSession(root: string): Promise<void> {
  const started = await call('rbook_session', {
    action: 'start',
    type: 'custom',
    title: 'A close with the project key',
    projectRoot: root,
  });
  expect(started.success).toBe(true);
  const closed = await call('rbook_session', {
    action: 'complete',
    sessionId: started.data!.sessionId,
    summary: 'Upload what is owed',
    projectRoot: root,
  });
  expect(closed.success).toBe(true);
  await __drainCheckpointBackfill();
}

/**
 * s109-m04 (#907; settled item 12). Meridian's store held the dashboard's id, slug and owner but no
 * `dashboard_registered` flag, so every explicit close sent a registration, and with its
 * project-scoped key the dashboard refused each one with a 400: the store never uploaded. A store
 * whose id the listing names as this account's own, with its owner confirmed, now writes its flag and
 * takes the registered path; no registration is ever sent with a project-scoped key.
 */
describe('#907: a store the dashboard lists as owned uploads instead of registering again', () => {
  /** The dashboard's id, slug and owner, and no flag unless one is given. */

  it('with the folder’s project-scoped key, an owned listing of its id takes the registered path as a heal, its flag left for the upload', async () => {
    const incumbent = remote('Mainsail');
    const project = await local('mainsail', 'Mainsail');
    known(project, incumbent);
    expect(metadata(project).dashboard_registered).toBeUndefined();
    const result = await checkAndRegister(project.root, client, 'project-scoped');
    expect(result?.error).toBeUndefined();
    expect(result?.projectSlug).toBe(incumbent.slug);
    expect(result?.healPending).toBe(true);
    // Round 3, NEW-1: the flag waits until the dashboard has taken this close's upload.
    expect(metadata(project).dashboard_registered).toBeUndefined();
    expect(requests).toContain('/api/projects/me');
    expect(registrations()).toEqual([]);
  });

  it('with a user key, an owned id is refused before registration, never healed', async () => {
    // Round 2, verifier A, N1: a user key's sync is not held to one project, so a store holding a
    // record's id and name might be another store; only the folder's own project key heals.
    const incumbent = remote('Mainsail');
    const before = Buffer.from(incumbent.snapshot);
    const project = await local('mainsail', 'Mainsail');
    known(project, incumbent);
    const result = await checkAndRegister(project.root, client, 'legacy-env');
    expect(result?.error?.code).toBe('DASHBOARD_PROJECT_ALREADY_EXISTS');
    // s114-m07 (decision 1921): with no project key for the folder, the remedy that can be followed
    // is deleting the record and closing again; closing "with this folder's project key" cannot be.
    expect(result?.error?.suggestion).toContain(
      'delete "Mainsail" on reasonbook.ai and close again'
    );
    expect(result?.error?.suggestion).not.toContain('close again signed by');
    expect(metadata(project).dashboard_registered).toBeUndefined();
    expect(requests).toContain('/api/projects/mine');
    expect(registrations()).toEqual([]);
    expect(incumbent.snapshot).toEqual(before);
  });

  it.each([false, true])(
    'a locally renamed store never registers a second owned record (archived=%s)',
    async (archived) => {
      const incumbent = remote('Old Name', { archived });
      const before = Buffer.from(incumbent.snapshot);
      const project = await local('renamed', 'New Name');
      known(project, incumbent);
      const result = await checkAndRegister(project.root, client, 'legacy-env');
      expect(result?.error?.code).toBe('DASHBOARD_PROJECT_ALREADY_EXISTS');
      expect(result?.error?.message).toContain('Old Name');
      // s114-m07 (decision 1921): restoring the name, a rename or restoring the archived record
      // led back to this refusal under a user key, so none is offered; deleting the record is.
      expect(result?.error?.suggestion).not.toContain('reasonbook rename');
      expect(result?.error?.suggestion).not.toContain('rbook_project(action="init"');
      expect(result?.error?.suggestion).toContain('delete "Old Name" on reasonbook.ai');
      expect(result?.error?.suggestion).toContain('no command detaches it from that record yet');
      expect(requests).toContain('/api/projects/mine');
      expect(registrations()).toEqual([]);
      expect(projects).toHaveLength(1);
      expect(metadata(project).dashboard_registered).toBeUndefined();
      expect(incumbent.snapshot).toEqual(before);
    }
  );

  it('suppresses an obsolete listing hint in registration logs while retaining the HTTP error', async () => {
    const project = await local('owned', 'Current');
    known(project, remote('Current'));
    vetoAtListing = path.join(path.dirname(project.file), 'dashboard-uploads.off');
    const log = jest.spyOn(process.stderr, 'write');
    try {
      const result = await checkAndRegister(project.root, client, 'legacy-env');
      expect(registrations()).toEqual([]);
      expect(result?.error?.currentState).toMatchObject({ httpStatus: 400 });
      const text = log.mock.calls.map(([line]) => String(line)).join(' ');
      expect(text).not.toMatch(/delete the old|close again/i);
      expect(text).toMatch(/HTTP 400.*uploads are off/i);
    } finally {
      log.mockRestore();
    }
  });

  it('an unavailable owned-project listing refuses registration rather than creating a second record', async () => {
    const incumbent = remote('Old Name');
    const project = await local('renamed-unavailable', 'New Name');
    known(project, incumbent);
    mineStatus = 503;
    const result = await checkAndRegister(project.root, client, 'legacy-env');
    expect(result?.error).toBeDefined();
    expect(result?.error?.message).toContain('503');
    expect(requests).toContain('/api/projects/mine');
    expect(registrations()).toEqual([]);
    expect(metadata(project).dashboard_registered).toBeUndefined();
  });

  it('a first registration with no dashboard id never asks the unavailable owned-project listing', async () => {
    const project = await local('brand-new', 'Brand New');
    mineStatus = 503;
    const result = await checkAndRegister(project.root, client, 'legacy-env');
    expect(result?.error).toBeUndefined();
    expect(requests).not.toContain('/api/projects/mine');
    expect(registrations()).toEqual(['/api/projects/register-new']);
    expect(metadata(project).dashboard_registered).toBe('true');
  });

  it.each([false, undefined])(
    'a listing of its id with isOwner %s writes no flag, and a project-scoped key sends no registration',
    async (isOwner) => {
      const incumbent = remote('Mainsail', { isOwner });
      const project = await local('mainsail', 'Mainsail');
      known(project, incumbent);
      const result = await checkAndRegister(project.root, client, 'project-scoped');
      expect(result?.error?.code).toBe('REGISTRATION_NEEDS_USER_KEY');
      expect(result?.error?.suggestion).toContain('rbook_auth(action="login_init")');
      // Revoke by folder reads the row closes sign with; list can hide it (critic A, F2).
      expect(result?.error?.suggestion).toContain(
        `rbook_auth(action="revoke", projectRoot="${project.root}")`
      );
      expect(result?.error?.suggestion).not.toContain('Un-archive');
      expect(metadata(project).dashboard_registered).toBeUndefined();
      expect(registrations()).toEqual([]);
    }
  );

  it.each([null, ' \t'])(
    'a project-scoped key with no usable dashboard id (%j) keeps the first-registration route',
    async (id) => {
      const project = await local('first-registration', 'First Registration');
      if (id !== null) known(project, { id, slug: 'first-registration' });
      const result = await checkAndRegister(project.root, client, 'project-scoped');
      expect(result?.error?.code).toBe('REGISTRATION_NEEDS_USER_KEY');
      expect(result?.error?.message).toContain('Nothing was uploaded');
      expect(result?.error?.suggestion).toContain('rbook_auth(action="login_init")');
      expect(result?.error?.suggestion).toContain(
        `rbook_auth(action="revoke", projectRoot="${project.root}")`
      );
      expect(result?.error?.suggestion).not.toContain('Un-archive');
      expect(metadata(project).dashboard_registered).toBeUndefined();
      expect(registrations()).toEqual([]);
    }
  );

  it.each([
    ['missing projects', {}],
    ['null projects', { projects: null }],
    ['non-array projects', { projects: {} }],
    ['non-record row', { projects: [null] }],
    ['missing row id', { projects: [{ name: 'Different project' }] }],
    ['spaced row id', { projects: [{ id: ' incumbent ' }] }],
    ['invalid owner flag', { projects: [{ id: 'incumbent', isOwner: 'true' }] }],
    ['incomplete count', { projects: [], totalCount: 1 }],
  ] as const)('a %s /me response gives no restore or revoke remedy', async (_, shape) => {
    const project = await local('unverified-listing', 'Unverified Listing');
    known(project, { id: 'incumbent', slug: 'unverified-listing' });
    meOverride = { data: { user: { id: 'user-tester', username: 'tester' }, ...shape } };
    const result = await checkAndRegister(project.root, client, 'project-scoped');
    expect(result?.error?.code).toBe('DASHBOARD_ERROR');
    expect(result?.error?.message).toContain('/api/projects/me');
    expect(result?.error?.suggestion).not.toMatch(/Un-archive|revoke/);
    expect(metadata(project).dashboard_project_id).toBe('incumbent');
    expect(metadata(project).dashboard_registered).toBeUndefined();
    expect(requests).toEqual(['/api/projects/me']);
  });

  it('a 200 /me envelope declaring failure gives no restore remedy', async () => {
    const project = await local('failed-envelope', 'Failed Envelope');
    known(project, { id: 'incumbent', slug: 'failed-envelope' });
    meOverride = {
      success: false,
      data: { user: { id: 'user-tester', username: 'tester' }, projects: [] },
    };
    const result = await checkAndRegister(project.root, client, 'project-scoped');
    expect(result?.error?.code).toBe('DASHBOARD_ERROR');
    expect(result?.error?.message).toContain('/api/projects/me');
    expect(result?.error?.suggestion).not.toContain('Un-archive');
    expect(requests).toEqual(['/api/projects/me']);
  });

  it.each([null, 'different-account'])(
    'does not infer an archive from a successful /me for the account %j',
    async (username) => {
      const project = await local('unconfirmed-owner', 'Unconfirmed Owner');
      known(project, { id: 'incumbent', slug: 'unconfirmed-owner' });
      meUser = username;
      const result = await checkAndRegister(project.root, client, 'project-scoped');
      expect(result?.error?.code).toBe('DASHBOARD_OWNER_MISMATCH');
      expect(result?.error?.suggestion).not.toMatch(/Un-archive|revoke/);
      expect(requests).toEqual(['/api/projects/me']);
    }
  );

  it('retains the HTTP listing refusal when /me is unavailable and a saved id exists', async () => {
    const project = await local('failed-listing', 'Failed Listing');
    known(project, { id: 'incumbent', slug: 'failed-listing' });
    meStatus = 503;
    const direct = await client.getMyProjects();
    const result = await checkAndRegister(project.root, client, 'project-scoped');
    expect(result?.error).toEqual(direct.error);
    expect(result?.error?.message).toContain('503');
    expect(result?.error?.suggestion).not.toContain('Un-archive');
    expect(registrations()).toEqual([]);
  });

  it('a malformed owned row cannot mark the saved record as replaced during a close', async () => {
    const project = await local('false-replacement', 'False Replacement');
    known(project, { id: 'incumbent', slug: 'false-replacement' });
    meOverride = {
      data: {
        user: { id: 'user-tester', username: 'tester' },
        projects: [{ slug: 'false-replacement', name: 'False Replacement', isOwner: true }],
      },
    };
    await useProjectKey(project.root);
    await closeSession(project.root);
    expect(graph.readUploadState(project.id)).toMatchObject({
      lastOutcome: 'failed',
      blocked: false,
      pauseReason: null,
      lastError: expect.stringContaining('/api/projects/me'),
    });
    expect(metadata(project).dashboard_project_id).toBe('incumbent');
    expect(metadata(project).dashboard_registered).toBeUndefined();
    expect(received.filter((entry) => entry.method !== 'GET')).toEqual([]);
  });

  it('a second store named like a record and holding its id, closed with a user key, never uploads over it', async () => {
    // Round 2, verifier A, N1: the old matcher's name tier could leave a store in exactly this state.
    const incumbent = remote('Mainsail');
    const before = Buffer.from(incumbent.snapshot);
    const project = await local('mainsail-second', 'Mainsail');
    known(project, incumbent);
    const started = await call('rbook_session', {
      action: 'start',
      type: 'custom',
      title: 'A second store closes',
      projectRoot: project.root,
    });
    expect(started.success).toBe(true);
    const closed = await call('rbook_session', {
      action: 'complete',
      sessionId: started.data!.sessionId,
      summary: 'It must not upload over the record',
      projectRoot: project.root,
    });
    expect(closed.success).toBe(true);
    await __drainCheckpointBackfill();
    expect(syncs).toEqual([]);
    expect(registrations()).toEqual([]);
    expect(metadata(project).dashboard_registered).toBeUndefined();
    expect(graph.readUploadState(project.id)?.lastError).toContain('Mainsail');
    expect(incumbent.snapshot).toEqual(before);
  });

  it('a store listed as owned under another name, with the project key, is refused by name, not as unregistered', async () => {
    // Round 2, verifier A, N2: "meridian" on the dashboard, "Meridian" here.
    const incumbent = remote('mainsail');
    const project = await local('mainsail-case', 'Mainsail');
    known(project, incumbent);
    const result = await checkAndRegister(project.root, client, 'project-scoped');
    expect(result?.error?.code).toBe('DASHBOARD_NAME_MISMATCH');
    expect(result?.error?.message).toContain('"mainsail"');
    expect(result?.error?.message).toContain('"Mainsail"');
    expect(result?.error?.suggestion).toContain(
      `rbook_project(action="init", projectRoot="${project.root}", projectName="mainsail")`
    );
    expect(metadata(project).dashboard_registered).toBeUndefined();
    expect(registrations()).toEqual([]);
  });

  it('an explicit MCP session close with the folder’s project key uploads once and never registers', async () => {
    const incumbent = remote('Mainsail');
    const before = Buffer.from(incumbent.snapshot);
    const project = await local('mainsail-mcp', 'Mainsail');
    known(project, incumbent);
    await useProjectKey(project.root);
    const started = await call('rbook_session', {
      action: 'start',
      type: 'custom',
      title: 'The owed upload',
      projectRoot: project.root,
    });
    expect(started.success).toBe(true);
    const closed = await call('rbook_session', {
      action: 'complete',
      sessionId: started.data!.sessionId,
      summary: 'Upload what is owed',
      projectRoot: project.root,
    });
    expect(closed.success).toBe(true);
    await __drainCheckpointBackfill();
    expect(registrations()).toEqual([]);
    expect(requests.filter((url) => url === '/api/sync/sqlite-backfill')).toHaveLength(1);
    expect(metadata(project).dashboard_registered).toBe('true');
    expect(graph.readUploadState(project.id)?.lastError ?? null).toBeNull();
    // The one sync goes to the listed project and carries this store's own bytes (critic A, F6).
    expect(syncs.map((sync) => sync.slug)).toEqual([incumbent.slug]);
    expect(witness(syncs[0]!.snapshot)).toBe('mainsail-mcp');
    // The record now holds this store's bytes: the store is that project, signed by its own key.
    expect(incumbent.snapshot).not.toEqual(before);
    expect(witness(incumbent.snapshot)).toBe('mainsail-mcp');
  });

  it('an MCP close signed by the project-scoped key uploads a listed store once and never registers', async () => {
    const incumbent = remote('Mainsail');
    const project = await local('mainsail-key', 'Mainsail');
    known(project, incumbent);
    await useProjectKey(project.root);
    await closeSession(project.root);
    expect(registrations()).toEqual([]);
    expect(requests.filter((url) => url === '/api/sync/sqlite-backfill')).toHaveLength(1);
    expect(metadata(project).dashboard_registered).toBe('true');
    expect(graph.readUploadState(project.id)?.lastError ?? null).toBeNull();
  });

  it.each([false, true])(
    'registered close and status offer conditional restore; the same key then heals the same id (long=%s)',
    async (long) => {
      const incumbent = remote('Unlisted', {
        archived: true,
        ...(long ? { id: 'id-"\\\n' + '🧾'.repeat(1100) } : {}),
      });
      const project = await local('unlisted-key', 'Unlisted');
      known(project, incumbent);
      projectKeyScope = incumbent.id;
      await useProjectKey(project.root);

      const connection = new Server(
        { name: 'registered-restore', version: '1.0.0' },
        { capabilities: { tools: {} } }
      );
      registerToolHandlers(await buildMissionProtocolContext(), connection);
      const caller = new Client({ name: 'restore-witness', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await connection.connect(serverTransport);
      await caller.connect(clientTransport);
      try {
        const close = async () => {
          const opened = await caller.callTool({
            name: 'rbook_session',
            arguments: {
              action: 'start',
              type: 'custom',
              projectRoot: project.root,
              title: 'Project-key restore witness',
            },
          });
          expect(opened.structuredContent).toMatchObject({ success: true });
          const { sessionId } = (opened.structuredContent as { data: { sessionId: string } }).data;
          const result = await caller.callTool({
            name: 'rbook_session',
            arguments: {
              action: 'complete',
              projectRoot: project.root,
              sessionId,
              summary: 'Local close precedes detached upload',
            },
          });
          expect(result.structuredContent).toMatchObject({
            success: true,
            data: { dashboardUpload: { started: true, why: null } },
          });
          expect(toolText(result)).toContain('Dashboard upload: started for this close');
          await __drainCheckpointBackfill();
        };

        await close();
        const state = graph.readUploadState(project.id);
        expect(state).toMatchObject({ lastOutcome: 'failed', blocked: false });
        const lastError = state?.lastError ?? '';
        const advice = 'If it is listed as archived, use Un-archive.';
        const retry = "Keep this folder's project key and close again after the restore.";
        expect(lastError).toContain(
          'Registration refused: this local record holds a saved dashboard project ID'
        );
        expect(lastError).toContain(advice);
        expect(lastError).toContain(retry);
        if (!long) expect(lastError).toContain(incumbent.id);
        else expect(lastError).toContain('[truncated; original JSON length=');
        expect(lastError).not.toContain('rbook_auth(action="revoke"');
        expect(lastError.length).toBeLessThanOrEqual(2000);
        expect(metadata(project).dashboard_registered).toBeUndefined();
        expect(metadata(project).dashboard_project_id).toBe(incumbent.id);
        expect(received.filter((entry) => entry.method !== 'GET')).toEqual([]);
        expect(received.find((entry) => entry.url === '/api/projects/me')?.authorization).toBe(
          'Bearer project-key'
        );

        const status = await caller.callTool({
          name: 'rbook_status',
          arguments: { projectRoot: project.root },
        });
        expect(status.structuredContent).toMatchObject({ success: true });
        expect(toolText(status)).toContain('Dashboard upload:');
        expect(toolText(status)).toContain(advice);
        expect(toolText(status)).toContain(retry);

        incumbent.archived = false;
        await close();
        expect(graph.readUploadState(project.id)).toMatchObject({
          lastOutcome: 'success',
          lastError: null,
        });
        expect(projects).toEqual([incumbent]);
        expect(metadata(project).dashboard_project_id).toBe(incumbent.id);
        expect(metadata(project).dashboard_registered).toBe('true');
        expect(witness(incumbent.snapshot)).toBe('unlisted-key');
        expect((await (await CredentialStore.create()).getProjectKey(project.root))?.keyId).toBe(
          'project'
        );
        expect(received.filter((entry) => entry.method !== 'GET')).toEqual([
          { method: 'POST', url: '/api/sync/sqlite-backfill', authorization: 'Bearer project-key' },
        ]);
      } finally {
        await caller.close();
        await connection.close();
      }
    }
  );

  it('a store holding another project’s id never registers another record or uploads over that project', async () => {
    // Critic A, F1: until 3f913561 the matcher wrote another project's id and slug into a store.
    const bravo = remote('Bravo');
    const before = Buffer.from(bravo.snapshot);
    const alpha = await local('alpha', 'Alpha');
    known(alpha, bravo);
    // Both credentials refuse; neither may turn the stored id into a second registration.
    expect((await checkAndRegister(alpha.root, client, 'project-scoped'))?.error?.code).toBe(
      'DASHBOARD_NAME_MISMATCH'
    );
    expect(metadata(alpha).dashboard_registered).toBeUndefined();
    await closeSession(alpha.root);
    expect(syncs).toEqual([]);
    expect(registrations()).toEqual([]);
    expect(projects).toHaveLength(1);
    expect(metadata(alpha).dashboard_project_id).toBe(bravo.id);
    expect(bravo.snapshot).toEqual(before);
  });

  it('a store with no recorded owner does not heal on that close; the next close, its owner confirmed, does', async () => {
    const incumbent = remote('Mainsail');
    const project = await local('mainsail-no-owner', 'Mainsail');
    known(project, incumbent);
    const db = new Database(project.file);
    try {
      db.exec("DELETE FROM metadata WHERE key IN ('owner', 'dashboard_username')");
    } finally {
      db.close();
    }
    const first = await checkAndRegister(project.root, client, 'project-scoped');
    expect(first?.error?.code).toBe('REGISTRATION_NEEDS_USER_KEY');
    expect(metadata(project).dashboard_registered).toBeUndefined();
    // The sign-in's identity is now the store's owner, so the next listing confirms it.
    expect(metadata(project).owner).toBe('tester');
    const second = await checkAndRegister(project.root, client, 'project-scoped');
    expect(second?.error).toBeUndefined();
    expect(second?.healPending).toBe(true);
    expect(registrations()).toEqual([]);
  });

  it('a flag of false heals as an absent one does', async () => {
    const incumbent = remote('Mainsail');
    const project = await local('mainsail-false', 'Mainsail');
    known(project, incumbent);
    const db = new Database(project.file);
    try {
      db.prepare(
        "INSERT OR REPLACE INTO metadata(key,value) VALUES ('dashboard_registered','false')"
      ).run();
    } finally {
      db.close();
    }
    const result = await checkAndRegister(project.root, client, 'project-scoped');
    expect(result?.error).toBeUndefined();
    expect(result?.healPending).toBe(true);
    expect(registrations()).toEqual([]);
  });

  it('a flag that cannot be saved after the upload is said, and the next close with the key marks it again', async () => {
    // Critic A, F3, as round 3 (NEW-1) moved the write after the upload.
    const incumbent = remote('Mainsail');
    const project = await local('mainsail-locked', 'Mainsail');
    known(project, incumbent);
    const db = new Database(project.file);
    try {
      db.exec(
        `CREATE TRIGGER flag_refused BEFORE INSERT ON metadata WHEN NEW.key = 'dashboard_registered'
         BEGIN SELECT RAISE(ABORT, 'flag refused'); END`
      );
    } finally {
      db.close();
    }
    const result = await checkAndRegister(project.root, client, 'project-scoped');
    expect(result?.healPending).toBe(true);
    const unsaved = await markRegistered(project.root);
    expect(unsaved).toContain('flag refused');
    expect(metadata(project).dashboard_registered).toBeUndefined();
    expect(registrations()).toEqual([]);
  });

  it('a store in the 2.1 schema, older than Mainsail’s 2.4, heals the same way', async () => {
    const incumbent = remote('Mainsail');
    const root = path.join(tmp, 'old-schema');
    const file = path.join(root, 'rbook', 'db', 'rbook.sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const id = randomUUID();
    const db = new Database(file);
    try {
      db.exec(
        fs.readFileSync(path.join(__dirname, '../../fixtures/old-schemas/schema-2.1.sql'), 'utf8')
      );
      const upsert = db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)');
      upsert.run('project_id', id);
      upsert.run('project_name', 'Mainsail');
      db.prepare(
        "INSERT INTO contexts (id, source_path, content) VALUES ('project_identity', 'context/PROJECT_IDENTITY.json', ?)"
      ).run(JSON.stringify({ project_id: id, project_name: 'Mainsail' }));
    } finally {
      db.close();
    }
    const project = { root, file, id };
    known(project, incumbent);
    const result = await checkAndRegister(root, client, 'project-scoped');
    expect(result?.error).toBeUndefined();
    expect(result?.projectSlug).toBe(incumbent.slug);
    expect(result?.healPending).toBe(true);
    // After the upload, the flag is written in the old schema's metadata table too.
    expect(await markRegistered(root)).toBeNull();
    expect(metadata(project).dashboard_registered).toBe('true');
    expect(registrations()).toEqual([]);
  });

  it('a heal the dashboard refuses leaves no flag, so a later user-key close cannot upload over the record (round 3, NEW-1)', async () => {
    // A second store named like a record and holding its id, in a folder whose project key belongs
    // to another record: its signed sync is refused, and with the flag written first a user-key
    // close after the key's revoke uploaded over the record.
    const incumbent = remote('Alpha');
    const other = remote('Alpha Two');
    const before = Buffer.from(incumbent.snapshot);
    const project = await local('alpha-second', 'Alpha');
    known(project, incumbent);
    await useProjectKey(project.root);
    projectKeyScope = other.id;
    await closeSession(project.root);
    expect(syncs.map((sync) => [sync.slug, sync.accepted])).toEqual([[incumbent.slug, false]]);
    expect(metadata(project).dashboard_registered).toBeUndefined();
    // The folder's key revoked (its local effect), then a close signed by the user key.
    await (await CredentialStore.create()).removeProjectKey(project.root);
    process.env.RBOOK_DASHBOARD_API_KEY = 'cmk_loopback';
    await closeSession(project.root);
    expect(syncs.filter((sync) => sync.accepted)).toEqual([]);
    expect(registrations()).toEqual([]);
    expect(graph.readUploadState(project.id)?.lastError).toContain('Alpha');
    expect(incumbent.snapshot).toEqual(before);
  });

  it('a listing that names the id as owned but gives no name offers no rename to "" (round 3, NEW-3)', async () => {
    const incumbent = remote('');
    const project = await local('mainsail-unnamed', 'Mainsail');
    known(project, incumbent);
    const result = await checkAndRegister(project.root, client, 'project-scoped');
    expect(result?.error?.code).toBe('DASHBOARD_NAME_MISMATCH');
    expect(result?.error?.message).toContain('gives it no name');
    expect(result?.error?.suggestion).not.toContain('projectName=""');
    expect(registrations()).toEqual([]);
  });

  it('a registered flag that cannot be read is said, never taken for a store that is not registered (round 3, NEW-4)', async () => {
    const incumbent = remote('Mainsail');
    const project = await local('mainsail-unread', 'Mainsail');
    known(project, incumbent);
    const { RbookDatabaseClient } = await import('../../../src/tools/rbook/client');
    const original = RbookDatabaseClient.prototype.getOne;
    const spy = jest.spyOn(RbookDatabaseClient.prototype, 'getOne').mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      if (args[0] === "SELECT value FROM metadata WHERE key = 'dashboard_registered'")
        return {
          success: false,
          error: { code: 'DB_QUERY_FAILED', message: 'injected read failure' },
        };
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      const result = await checkAndRegister(project.root, client, 'project-scoped');
      expect(result?.error?.message).toContain('injected read failure');
      expect(result?.error?.code).not.toBe('DASHBOARD_NAME_MISMATCH');
      expect(result?.error?.code).not.toBe('REGISTRATION_NEEDS_USER_KEY');
      expect(registrations()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a byte copy in another folder, holding the same ids, cannot open to close, so it never heals or uploads', async () => {
    const incumbent = remote('Mainsail');
    const original = await local('mainsail-original', 'Mainsail');
    known(original, incumbent);
    const copyRoot = path.join(tmp, 'mainsail-copy');
    const copyFile = path.join(copyRoot, 'rbook', 'db', 'rbook.sqlite');
    fs.mkdirSync(path.dirname(copyFile), { recursive: true });
    fs.copyFileSync(original.file, copyFile);
    const copy = { root: copyRoot, file: copyFile, id: original.id };
    // A guard, not a change: the registry binds the project id to the original's folder, so the copy
    // is refused before any write, and so before the close whose upload could heal it (#907's
    // byte-copy case, E4). A copy on another machine is settled item 12's admitted residual.
    const started = await call('rbook_session', {
      action: 'start',
      type: 'custom',
      title: 'A copy closes',
      projectRoot: copyRoot,
    });
    expect(started.success).toBe(false);
    expect(started.error?.message).toContain('Project identity collision');
    await __drainCheckpointBackfill();
    expect(requests).toEqual([]);
    expect(metadata(copy).dashboard_registered).toBeUndefined();
    expect(metadata(original).dashboard_registered).toBeUndefined();
  });
});

/**
 * s114-m07 (decision 1921; the plan's section "s114-m07"). A store that names an owner registers only
 * while that owner is signed in; a refused user-key close of a store holding a record's id offers only
 * remedies that can be followed; and next step 937's five folds.
 */
describe('s114-m07: no registration under the wrong account, and refusals that can be followed', () => {
  /** A store that names an owner and an address and holds no dashboard registration. */
  async function owned(folder: string, owner = 'tester', name = 'Alpha'): Promise<LocalProject> {
    const project = await local(folder, name);
    const db = new Database(project.file);
    try {
      const upsert = db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)');
      upsert.run('owner', owner);
      upsert.run('dashboard_username', owner);
      const row = db.prepare("SELECT content FROM contexts WHERE id='project_identity'").get() as {
        content: string;
      };
      const address = `rbook://${owner}/${name.toLowerCase()}`;
      db.prepare("UPDATE contexts SET content=? WHERE id='project_identity'").run(
        JSON.stringify({
          ...JSON.parse(row.content),
          rbook_address: address,
          [LEGACY.identityAddressKey]: address,
        })
      );
    } finally {
      db.close();
    }
    return project;
  }
  const meCalls = () => requests.filter((url) => url === '/api/projects/me').length;
  const noticeOf = async (project: LocalProject, error: { code: string; message: string }) => {
    const outcome = await storedOutcome(project.root, error as never);
    graph.markUploadOwed(project.id, Date.now(), true);
    const lease = graph.claimUpload(project.id, true)!;
    expect(graph.finishUpload(project.id, lease, outcome)).toBe(true);
    return formatUploadNotice(graph.readUploadState(project.id)!);
  };

  describe('the wrong-account guard', () => {
    it("registers the owner's own first store after one more /me", async () => {
      const project = await owned('own');
      const result = await checkAndRegister(project.root, client, 'legacy-env');
      expect(result?.error).toBeUndefined();
      expect(meCalls()).toBe(1);
      expect(registrations()).toEqual(['/api/projects/register-new']);
      expect(metadata(project).dashboard_registered).toBe('true');
    });

    it.each(['legacy-env', 'user-scoped'] as const)(
      'refuses a store whose owner is not the signed-in account, registering nothing (%s key)',
      async (keySource) => {
        meUser = 'someone-else';
        const project = await owned(`mismatch-${keySource}`);
        const result = await checkAndRegister(project.root, client, keySource);
        expect(result?.error?.code).toBe('DASHBOARD_OWNER_MISMATCH');
        expect(result?.error?.message).toBe(
          'Owner mismatch: this store names tester as its owner and holds no dashboard registration, and the signed-in account is someone-else. Sign in as tester to register it there. No command moves a store to another account yet; nothing was registered or uploaded.'
        );
        expect(registrations()).toEqual([]);
        expect(syncs).toEqual([]);
        expect(metadata(project).dashboard_registered).toBeUndefined();
        expect(metadata(project).dashboard_project_id).toBeUndefined();
        expect(metadata(project).owner).toBe('tester');
      }
    );

    it.each([
      [401, 'DASHBOARD_AUTH_FAILED'],
      [500, undefined],
    ] as const)(
      'refuses when /me answers %s, keeping its own error and code',
      async (status, code) => {
        meStatus = status;
        const direct = await client.getMyProjects();
        requests = [];
        const project = await owned(`me-${status}`);
        const result = await checkAndRegister(project.root, client, 'legacy-env');
        expect(result?.error?.code).toBe(code ?? direct.error?.code);
        expect(result?.error?.message).toBe(direct.error?.message);
        expect(registrations()).toEqual([]);
        expect(metadata(project).dashboard_registered).toBeUndefined();
      }
    );

    it('refuses when /me answers with no user', async () => {
      meUser = null;
      const project = await owned('me-no-user');
      const result = await checkAndRegister(project.root, client, 'legacy-env');
      expect(result?.error?.code).toBe('DASHBOARD_OWNER_MISMATCH');
      expect(result?.error?.message).toContain('did not say which account is signed in');
      expect(registrations()).toEqual([]);
    });

    it('takes a dashboard id of only spaces for no id, as the owner checks do (round 1)', async () => {
      meUser = 'someone-else';
      const project = await owned('blank-id');
      const db = new Database(project.file);
      db.prepare(
        "INSERT OR REPLACE INTO metadata(key,value) VALUES ('dashboard_project_id', '  ')"
      ).run();
      db.close();
      const result = await checkAndRegister(project.root, client, 'legacy-env');
      expect(result?.error?.code).toBe('DASHBOARD_OWNER_MISMATCH');
      expect(requests).not.toContain('/api/projects/mine');
      expect(registrations()).toEqual([]);
      expect(metadata(project).dashboard_registered).toBeUndefined();
    });

    it("leaves the project-scoped key's own refusal in its place", async () => {
      meUser = 'someone-else';
      const project = await owned('project-key');
      const result = await checkAndRegister(project.root, client, 'project-scoped');
      expect(result?.error?.code).toBe('REGISTRATION_NEEDS_USER_KEY');
      expect(meCalls()).toBe(0);
      expect(registrations()).toEqual([]);
    });

    it('does not add the check to a message send, which resolves the owner as before', async () => {
      meUser = 'someone-else';
      const project = await owned('message-send');
      const resolved = await withClientAsync(
        async (db) => ({ success: true, data: await resolveAndPersistOwner(db, client) }),
        { projectRoot: project.root }
      );
      expect(resolved.success).toBe(true);
      expect(resolved.data?.error).toBeUndefined();
      expect(resolved.data?.owner).toBe('tester');
      expect(meCalls()).toBe(0);
    });

    it('registers a store that names no owner under the signed-in account, as before', async () => {
      meUser = 'someone-else';
      const project = await local('no-owner', 'Unowned');
      const result = await checkAndRegister(project.root, client, 'legacy-env');
      expect(result?.error).toBeUndefined();
      expect(registrations()).toEqual(['/api/projects/register-new']);
      expect(metadata(project).owner).toBe('someone-else');
    });

    it('gives a legacy-layout store the same verdicts', async () => {
      const root = path.join(tmp, 'legacy');
      const file = seedLegacyMigrationStore(root);
      const db = new Database(file);
      try {
        const upsert = db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)');
        upsert.run('project_name', 'Legacy');
        upsert.run('owner', 'tester');
        upsert.run('dashboard_username', 'tester');
      } finally {
        db.close();
      }
      meUser = 'someone-else';
      expect((await checkAndRegister(root, client, 'legacy-env'))?.error?.code).toBe(
        'DASHBOARD_OWNER_MISMATCH'
      );
      expect(registrations()).toEqual([]);
      meUser = 'tester';
      expect((await checkAndRegister(root, client, 'legacy-env'))?.error).toBeUndefined();
      expect(registrations()).toEqual(['/api/projects/register-new']);
    });

    it('two racing first closes register once, the check running inside the upload lease', async () => {
      const project = await owned('racing');
      await Promise.all([
        triggerCheckpointBackfill({ projectRoot: project.root, force: true }),
        triggerCheckpointBackfill({ projectRoot: project.root, force: true }),
      ]);
      await __drainCheckpointBackfill();
      expect(registrations()).toEqual(['/api/projects/register-new']);
      expect(projects).toHaveLength(1);
      expect(metadata(project).dashboard_registered).toBe('true');
    });
  });

  it('reads each of the four owner-mismatch remedies from a close’s notice, in full', async () => {
    meUser = 'someone-else';
    const fresh = await owned('notice-guard');
    const guard = (await checkAndRegister(fresh.root, client, 'legacy-env'))!.error!;
    const incumbent = remote('Listed');
    const listed = await local('notice-listed', 'Listed');
    known(listed, incumbent);
    const inspected = (await inspectUploadOwner(listed.root, {
      client,
      keySource: 'legacy-env',
    } as never))!.error!;
    const resolved = await withClientAsync(
      async (db) => ({ success: true, data: await resolveAndPersistOwner(db, client) }),
      { projectRoot: listed.root }
    );
    const listing = resolved.data!.error!;
    // owner-resolution's third site; no close reaches it with its error kept today.
    const differs = {
      code: 'DASHBOARD_OWNER_MISMATCH',
      message: "Owner mismatch: the dashboard account differs from this store's owner (tester).",
      suggestion: 'Sign in to the account that owns this store; no upload was sent.',
    };
    // That third site is read from the source too, so its prefix is pinned though no close reaches
    // it: every owner-mismatch error in src opens with the prefix (round 1 of the critic).
    const src = path.resolve(__dirname, '../../../src');
    const sites = (fs.readdirSync(src, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) => [
        ...fs
          .readFileSync(path.join(src, file), 'utf8')
          .matchAll(/code: 'DASHBOARD_OWNER_MISMATCH',\s*message: (\S+)/g),
      ])
      .map((match) => match[1]);
    expect(sites).toHaveLength(5);
    for (const message of sites) expect(message.startsWith('`${OWNER_MISMATCH_PREFIX}')).toBe(true);
    for (const error of [guard, inspected, listing, differs]) {
      expect(error.code).toBe('DASHBOARD_OWNER_MISMATCH');
      expect(error.message.startsWith('Owner mismatch: ')).toBe(true);
      const notice = await noticeOf(fresh, error);
      expect(notice).toContain(error.message);
      expect(notice).toContain(error.suggestion!);
    }
  });

  describe("a user-key close of a store holding a record's id without its flag", () => {
    async function refused(folder: string) {
      const incumbent = remote('Alpha');
      const project = await local(folder, 'Alpha');
      known(project, incumbent);
      const result = await checkAndRegister(project.root, client, 'legacy-env');
      expect(result?.error?.code).toBe('DASHBOARD_PROJECT_ALREADY_EXISTS');
      return { incumbent, project, suggestion: result!.error!.suggestion! };
    }
    const deleteOnDashboard = (incumbent: RemoteProject) => {
      projects = projects.filter((p) => p.id !== incumbent.id);
      deletedSlugs.add(incumbent.slug);
    };

    it('names deleting the record and closing again, which, followed, registers this store anew', async () => {
      const { incumbent, project, suggestion } = await refused('delete-and-close');
      expect(suggestion).toContain(
        'delete "Alpha" on reasonbook.ai and close again, with no manual upload in between'
      );
      expect(suggestion).toContain('no command detaches it from that record yet');
      deleteOnDashboard(incumbent);
      await closeSession(project.root);
      expect(registrations()).toEqual(['/api/projects/register-new']);
      expect(metadata(project).dashboard_registered).toBe('true');
      expect(metadata(project).dashboard_project_id).not.toBe(incumbent.id);
      expect(graph.readUploadState(project.id)?.lastError ?? null).toBeNull();
    });

    it('a manual upload between the deletion and the close holds every later close (the first trap)', async () => {
      const { incumbent, project } = await refused('manual-upload-trap');
      deleteOnDashboard(incumbent);
      const backfill = await rbookDbBackfill({ projectRoot: project.root });
      expect(backfill.success).toBe(false);
      await closeSession(project.root);
      expect(registrations()).toEqual([]);
      expect(graph.readUploadState(project.id)?.pauseReason).toBe('deleted');
    });

    it('another store registering the name first holds this close as replaced (the second trap)', async () => {
      const { incumbent, project } = await refused('replaced-trap');
      deleteOnDashboard(incumbent);
      remote('Alpha');
      await closeSession(project.root);
      expect(registrations()).toEqual([]);
      expect(graph.readUploadState(project.id)?.pauseReason).toBe('replaced');
    });

    /** A close made with the clock moved on, for the pause a key refused for 15 minutes sets. */
    async function closeLater(root: string, minutes: number): Promise<void> {
      const clock = Date.now.bind(Date);
      const later = jest.spyOn(Date, 'now').mockImplementation(() => clock() + minutes * 60_000);
      try {
        await closeSession(root);
      } finally {
        later.mockRestore();
      }
    }
    /** An archived record whose folder key reasonbook.ai refuses, refused once through the 401 swap. */
    async function refusedKey(folder: string) {
      // A close resolves the folder's project key first, so a close reaches this refusal with a key
      // row stored only when reasonbook.ai answers that key 401 and the owner's /me does not list the
      // record (here archived), and the close takes the owner's user key (round 1 of the critic).
      const incumbent = remote('Alpha', { archived: true });
      const project = await local(folder, 'Alpha');
      known(project, incumbent);
      await useProjectKey(project.root);
      deadProjectKey = true;
      await closeSession(project.root);
      const refusal = graph.readUploadState(project.id)?.lastError ?? '';
      expect(refusal).toContain(
        `Registration refused: reasonbook.ai already lists this store's dashboard id as "Alpha" (${incumbent.slug}).`
      );
      expect(refusal).toContain(
        "reasonbook.ai refused this folder's project key, so this close was signed by your user key, which cannot mark the store registered."
      );
      expect(refusal).toContain(
        'If this store is "Alpha"\'s own, restore "Alpha" on reasonbook.ai if it is archived and close again'
      );
      expect(refusal).toContain(
        'If rbook_status() then shows automatic uploads paused with reason project-key, delete "Alpha" on reasonbook.ai and close again, with no manual upload in between: this store registers anew.'
      );
      expect(refusal).not.toContain('close again signed by');
      expect(registrations()).toEqual([]);
      return { incumbent, project };
    }

    it("with this folder's project key refused once, restoring the archived record and closing once the key answers heals it, deleting nothing (critic round 2)", async () => {
      const { incumbent, project } = await refusedKey('refused-once');
      incumbent.archived = false;
      deadProjectKey = false;
      await closeSession(project.root);
      expect(registrations()).toEqual([]);
      expect(metadata(project).dashboard_registered).toBe('true');
      expect(metadata(project).dashboard_project_id).toBe(incumbent.id);
      expect(syncs.filter((sync) => sync.accepted).map((sync) => sync.slug)).toEqual([
        incumbent.slug,
      ]);
    });

    it("with this folder's project key refused for good, restoring leads to the project-key pause, and deleting then registers this store anew", async () => {
      const { incumbent, project } = await refusedKey('refused-key');
      incumbent.archived = false;
      await closeSession(project.root);
      expect(graph.readUploadState(project.id)?.lastError).toContain('Authentication failed');
      expect(graph.readUploadState(project.id)?.pauseReason ?? null).toBeNull();
      await closeLater(project.root, 16);
      const paused = formatUploadNotice(graph.readUploadState(project.id)!);
      expect(paused).toContain('automatic uploads paused since');
      expect(paused).toContain('reason project-key');
      expect(registrations()).toEqual([]);
      deleteOnDashboard(incumbent);
      await closeLater(project.root, 17);
      expect(registrations()).toEqual(['/api/projects/register-new']);
      expect(metadata(project).dashboard_registered).toBe('true');
      expect(metadata(project).dashboard_project_id).not.toBe(incumbent.id);
    });

    it('reads a stored id with spaces around it as that id: its archived record is refused as listed, never registered again (critic round 2)', async () => {
      // Archived, so owner resolution's /me does not list it and leaves the stored id as it is.
      const incumbent = remote('Alpha', { archived: true });
      const project = await local('spaced-id', 'Alpha');
      known(project, incumbent);
      const db = new Database(project.file);
      db.prepare(
        "INSERT OR REPLACE INTO metadata(key,value) VALUES ('dashboard_project_id', ?)"
      ).run(`${incumbent.id} `);
      db.close();
      const result = await checkAndRegister(project.root, client, 'legacy-env');
      expect(result?.error?.code).toBe('DASHBOARD_PROJECT_ALREADY_EXISTS');
      expect(registrations()).toEqual([]);
      expect(metadata(project).dashboard_project_id).toBe(`${incumbent.id} `);
    });

    it.each(['off', 'damaged'])(
      'reissue preserves a project-key hold without suggesting deletion while uploads are %s',
      async (state) => {
        const incumbent = remote('Alpha');
        const project = await local('reissue-hold', 'Alpha');
        known(project, incumbent);
        await useProjectKey(project.root);
        deadProjectKey = true;
        await closeSession(project.root);
        await closeLater(project.root, 16);
        const hold = graph.readUploadState(project.id);
        expect(hold?.pauseReason).toBe('project-key');
        fs.writeFileSync(
          path.join(path.dirname(project.file), 'dashboard-uploads.off'),
          state === 'off' ? 'Reasonbook dashboard uploads off\n' : 'partial'
        );
        const reply = await executeMissionProtocolTool(
          'rbook_auth',
          { action: 'reissue', projectRoot: project.root },
          await buildMissionProtocolContext()
        );
        const rendered = reply.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
        expect(reply.structuredContent).toMatchObject({
          success: false,
          error: { code: 'PROJECT_NOT_REGISTERED', message: expect.stringContaining(incumbent.id) },
        });
        for (const answer of [rendered, JSON.stringify(reply.structuredContent)]) {
          expect(answer).not.toMatch(/delete it|close a session|close again/i);
          expect(answer).toMatch(state === 'off' ? /uploads are off/i : /withheld/i);
        }
        expect(graph.readUploadState(project.id)).toEqual(hold);
      }
    );

    it('reissue says the store records its dashboard id without its flag', async () => {
      const incumbent = remote('Alpha');
      const project = await local('reissue', 'Alpha');
      known(project, incumbent);
      const result = await call('rbook_auth', { action: 'reissue', projectRoot: project.root });
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain(
        `records dashboard project ${incumbent.id} but is not marked registered`
      );
    });

    it('reissue names signing in again on a refused key, and deleting only after the project-key pause, which, followed, registers this store anew', async () => {
      // An active record and a dead folder key: the close answers that authentication failed, whose
      // own suggestion names reissue, so reissue's refusal names the route itself (critic round 1).
      const incumbent = remote('Alpha');
      const project = await local('reissue-route', 'Alpha');
      known(project, incumbent);
      await useProjectKey(project.root);
      deadProjectKey = true;
      await closeSession(project.root);
      expect(graph.readUploadState(project.id)?.lastError).toContain('Authentication failed');
      const reissue = await call('rbook_auth', { action: 'reissue', projectRoot: project.root });
      expect(reissue.error?.code).toBe('PROJECT_NOT_REGISTERED');
      expect(reissue.error?.suggestion).toContain(
        'If it says authentication failed, sign in again with rbook_auth(action="login_init"), then login_complete, and close again.'
      );
      expect(reissue.error?.suggestion).toContain(
        "If rbook_status() then shows uploads paused with reason project-key and the project is this store's own, delete it on reasonbook.ai and close again, with no manual upload between: this store registers anew, the project's copy, shares and keys go, and other copies stop uploading."
      );
      // Read through the dispatch, whose bound cuts a longer field to a preview (critic round 3).
      expect(JSON.stringify(reissue.error!.suggestion).length).toBeLessThanOrEqual(512);
      await closeLater(project.root, 16);
      expect(formatUploadNotice(graph.readUploadState(project.id)!)).toContain(
        'reason project-key'
      );
      expect(registrations()).toEqual([]);
      deleteOnDashboard(incumbent);
      await closeLater(project.root, 17);
      expect(registrations()).toEqual(['/api/projects/register-new']);
      expect(metadata(project).dashboard_registered).toBe('true');
      expect(metadata(project).dashboard_project_id).not.toBe(incumbent.id);
    });

    it('R1: after a working key answered 401 once, reissue names no deletion before the pause, and closing again heals the store (critic round 2)', async () => {
      const incumbent = remote('Alpha');
      const project = await local('reissue-r1', 'Alpha');
      known(project, incumbent);
      await useProjectKey(project.root);
      deadProjectKey = true;
      await closeSession(project.root);
      expect(graph.readUploadState(project.id)?.lastError).toContain('Authentication failed');
      const reissue = await call('rbook_auth', { action: 'reissue', projectRoot: project.root });
      expect(reissue.error?.suggestion).toContain(
        'If it says authentication failed, sign in again'
      );
      expect(formatUploadNotice(graph.readUploadState(project.id)!)).not.toContain(
        'reason project-key'
      );
      deadProjectKey = false;
      await closeSession(project.root);
      expect(registrations()).toEqual([]);
      expect(metadata(project).dashboard_registered).toBe('true');
      expect(metadata(project).dashboard_project_id).toBe(incumbent.id);
    });

    it("R2: with no project key and the user's key refused, reissue names signing in again, after which the close names the delete route (critic round 2)", async () => {
      const incumbent = remote('Alpha');
      const project = await local('reissue-r2', 'Alpha');
      known(project, incumbent);
      meStatus = 401;
      await closeSession(project.root);
      expect(graph.readUploadState(project.id)?.lastError).toContain('Authentication failed');
      const reissue = await call('rbook_auth', { action: 'reissue', projectRoot: project.root });
      expect(reissue.error?.suggestion).toContain(
        'If it says authentication failed, sign in again'
      );
      meStatus = 200;
      await closeSession(project.root);
      expect(graph.readUploadState(project.id)?.lastError).toContain(
        'If this store is "Alpha"\'s own and this machine holds no project key for its folder, delete "Alpha" on reasonbook.ai and close again'
      );
      expect(registrations()).toEqual([]);
      deleteOnDashboard(incumbent);
      await closeSession(project.root);
      expect(registrations()).toEqual(['/api/projects/register-new']);
    });

    it('reissue reads a dashboard id of only spaces as no id (critic round 2)', async () => {
      const project = await local('reissue-blank', 'Alpha');
      const db = new Database(project.file);
      db.prepare(
        "INSERT OR REPLACE INTO metadata(key,value) VALUES ('dashboard_project_id', '  ')"
      ).run();
      db.close();
      const result = await call('rbook_auth', { action: 'reissue', projectRoot: project.root });
      expect(result.error?.message).toBe(`No dashboard_project_id recorded for ${project.root}`);
    });
  });

  describe("next step 937's five folds", () => {
    it('T1: a sync answered with errors leaves the flag absent, and a clean close then sets it', async () => {
      const incumbent = remote('Mainsail');
      const project = await local('t1', 'Mainsail');
      known(project, incumbent);
      await useProjectKey(project.root);
      syncErrors = ['row 7 was refused'];
      await closeSession(project.root);
      expect(metadata(project).dashboard_registered).toBeUndefined();
      expect(graph.readUploadState(project.id)?.lastError).toContain('row 7 was refused');
      syncErrors = [];
      await closeSession(project.root);
      expect(metadata(project).dashboard_registered).toBe('true');
    });

    it('T2: an upload to a named destination leaves an unflagged store unflagged (the manual upload, an admitted case)', async () => {
      const incumbent = remote('Mainsail');
      const project = await local('t2', 'Mainsail');
      known(project, incumbent);
      const attempt = await attemptDashboardUpload(project.root, false, {
        sqlitePath: project.file,
        projectSlug: incumbent.slug,
        expectedSlug: incumbent.slug,
      });
      expect(attempt.outcome.success).toBe(true);
      expect(syncs.map((sync) => sync.slug)).toEqual([incumbent.slug]);
      expect(metadata(project).dashboard_registered).toBeUndefined();
    });

    it('T2: a manual upload through rbook_db backfill leaves an unflagged store unflagged (the same admitted case)', async () => {
      const incumbent = remote('Mainsail');
      const project = await local('t2-backfill', 'Mainsail');
      known(project, incumbent);
      const backfill = await rbookDbBackfill({ projectRoot: project.root });
      expect(backfill.success).toBe(true);
      expect(syncs.map((sync) => sync.slug)).toEqual([incumbent.slug]);
      expect(registrations()).toEqual([]);
      expect(metadata(project).dashboard_registered).toBeUndefined();
    });

    it('T3: a refused flag write, then a second close that sets it', async () => {
      const incumbent = remote('Mainsail');
      const project = await local('t3', 'Mainsail');
      known(project, incumbent);
      await useProjectKey(project.root);
      const db = new Database(project.file);
      db.exec(
        "CREATE TRIGGER refuse_flag BEFORE INSERT ON metadata WHEN NEW.key = 'dashboard_registered' BEGIN SELECT RAISE(ABORT, 'flag refused'); END;"
      );
      db.close();
      await closeSession(project.root);
      expect(syncs.filter((sync) => sync.accepted)).toHaveLength(1);
      expect(metadata(project).dashboard_registered).toBeUndefined();
      const reopened = new Database(project.file);
      reopened.exec('DROP TRIGGER refuse_flag');
      reopened.close();
      await closeSession(project.root);
      expect(metadata(project).dashboard_registered).toBe('true');
    });

    it.each([
      [
        'the automatic close',
        "SELECT value FROM metadata WHERE key = 'dashboard_registered'",
        false,
      ],
      ['the explicit close', "SELECT value FROM metadata WHERE key = 'dashboard_registered'", true],
      ['the id read', "SELECT value FROM metadata WHERE key = 'dashboard_project_id'", true],
    ] as const)(
      'W1: a local read that fails in %s names the store and says nothing was sent',
      async (_where, sql, allowRegister) => {
        const incumbent = remote('Mainsail');
        const project = await local(`w1-${String(allowRegister)}-${sql.length}`, 'Mainsail');
        known(project, incumbent);
        if (!allowRegister) {
          const db = new Database(project.file);
          db.prepare(
            "INSERT OR REPLACE INTO metadata(key,value) VALUES ('dashboard_registered','true')"
          ).run();
          db.close();
        }
        const { RbookDatabaseClient } = await import('../../../src/tools/rbook/client');
        const original = RbookDatabaseClient.prototype.getOne;
        const spy = jest
          .spyOn(RbookDatabaseClient.prototype, 'getOne')
          .mockImplementation(function (this: unknown, ...args: unknown[]) {
            if (args[0] === sql)
              return { success: false, error: { code: 'DB_QUERY_FAILED', message: 'injected' } };
            return (original as (...a: unknown[]) => unknown).apply(this, args);
          } as never);
        try {
          const result = await checkAndRegister(project.root, client, 'legacy-env', allowRegister);
          expect(result?.error?.code).toBe('DB_QUERY_FAILED');
          expect(result?.error?.message).toContain(project.file);
          expect(result?.error?.message).toContain('Nothing was uploaded.');
          expect(result?.error?.suggestion).not.toContain('dashboard logs');
          expect(registrations()).toEqual([]);
        } finally {
          spy.mockRestore();
        }
      }
    );

    it('W2: markRegistered names the open error for a folder with no store', async () => {
      const unsaved = await markRegistered(path.join(tmp, 'no-store-here'));
      expect(unsaved).not.toBe('the flag could not be read back');
      expect(unsaved).toContain('directory not found starting from');
    });
  });
});
