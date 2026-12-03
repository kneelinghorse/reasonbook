// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m08 (next step 951): a send's advertised MCP root counts as the sender's only by the address its
// ABOUTME: store holds, through rbook_message's own send handler on real stores and a loopback dashboard double.
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { CredentialStore } from '../../../src/intelligence/credential-store';
import { LEGACY } from '../../../src/intelligence/legacy-compat';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { seedLegacyMigrationStore } from '../../helpers/legacyMigrationStore';
import { rbookMessage } from '../../../src/tools/rbook/rbook-message';
import { seedRbookDb } from '../../helpers/seedRbookDb';

const ENV = [
  'RBOOK_CONFIG_DIR',
  'RBOOK_DASHBOARD_URL',
  'RBOOK_DASHBOARD_API_KEY',
  'RBOOK_CHECKPOINT_SYNC',
] as const;

let tmp: string;
let server: http.Server;
let requests: string[];
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-advertised-roots-')));
  process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
  process.env.RBOOK_CHECKPOINT_SYNC = 'off';
  CredentialStore.resetInstance();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  requests = [];
  server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    const url = req.url ?? '';
    if (url.startsWith('/api/messages/resolve')) {
      res.end(
        JSON.stringify({
          success: true,
          data: {
            projectId: '33333333-3333-4333-8333-333333333333',
            projectName: 'Receiver',
            projectSlug: 'receiver',
          },
        })
      );
      return;
    }
    if (req.method === 'POST' && url === '/api/messages') {
      res.statusCode = 201;
      res.end(
        JSON.stringify({
          success: true,
          data: { messageId: 'message-1', status: 'pending', createdAt: new Date().toISOString() },
        })
      );
      return;
    }
    if (url === '/api/projects/me') {
      res.end(
        JSON.stringify({ data: { user: { id: 'user-derek', username: 'derek' }, projects: [] } })
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'Unexpected request' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.RBOOK_DASHBOARD_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.RBOOK_DASHBOARD_API_KEY = 'cmk_loopback';
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  CredentialStore.resetInstance();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  for (const key of ENV)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A registered store that holds `address` with a dashboard id, as a sender's store does. */
async function holder(name: string, address: string): Promise<string> {
  const root = path.join(tmp, name);
  seedRbookDb(root, {
    projectId: name,
    projectName: name,
    slug: name,
    owner: 'derek',
    dashboardProjectId: '0f5f04b2-7e66-4390-a492-c2f5f8f1757f',
    rbookAddress: address,
  });
  (await ProjectGraphRegistry.create()).registerStore(root);
  return root;
}

/** A store with no identity row whose owner and slug would derive `slug`'s address in memory. */
function rowless(name: string, slug: string): string {
  const root = path.join(tmp, name);
  const file = seedRbookDb(root, { projectId: name, projectName: slug, slug, owner: 'derek' });
  const db = new Database(file);
  db.prepare("DELETE FROM contexts WHERE id = 'project_identity'").run();
  db.close();
  return root;
}

// The tool's own handler: the MCP dispatcher passes the client's roots only when no projectRoot is
// given (server-request-context.ts), so it never pairs an explicit sender with advertised roots.
const send = (projectRoot: string, advertisedRoots: string[]) =>
  rbookMessage({
    action: 'send',
    targetAddress: 'rbook://derek/receiver',
    type: 'question',
    summary: 'Which project sends this?',
    projectRoot,
    advertisedRoots,
  });
const sends = () => requests.filter((request) => request === 'POST /api/messages');

describe('s114-m08 (next step 951): an advertised root counts by the address its store holds', () => {
  it("refuses a row-less root that would derive the holder's address, sending nothing (s110-m01 critic X2)", async () => {
    const sender = await holder('holder', 'rbook://derek/holder');
    const bystander = rowless('bystander', 'holder');
    const answer = await send(sender, [bystander]);
    expect(answer.success).toBe(false);
    expect(answer.error?.code).toBe('SENDER_ATTRIBUTION_MISMATCH');
    expect(answer.error?.message).toContain(
      "Resolved sender address 'rbook://derek/holder' is not the address stored in any advertised MCP root."
    );
    expect(sends()).toEqual([]);
  });

  it("still sends when the sender's own root is advertised", async () => {
    const sender = await holder('holder', 'rbook://derek/holder');
    const answer = await send(sender, [rowless('bystander', 'holder'), sender]);
    expect(answer.success).toBe(true);
    expect(sends()).toHaveLength(1);
  });

  it('refuses a root storing another address, as before', async () => {
    const sender = await holder('holder', 'rbook://derek/holder');
    const other = await holder('other', 'rbook://derek/other');
    const answer = await send(sender, [other]);
    expect(answer.error?.code).toBe('SENDER_ATTRIBUTION_MISMATCH');
    expect(answer.error?.message).not.toContain('could not be read');
    expect(sends()).toEqual([]);
  });

  it('names a root whose store could not be read when no root matches', async () => {
    const sender = await holder('holder', 'rbook://derek/holder');
    const broken = path.join(tmp, 'broken');
    fs.mkdirSync(path.join(broken, 'rbook', 'db'), { recursive: true });
    fs.writeFileSync(path.join(broken, 'rbook', 'db', 'rbook.sqlite'), 'not a database');
    const empty = path.join(tmp, 'no-store');
    fs.mkdirSync(empty);
    const answer = await send(sender, [broken, empty]);
    expect(answer.error?.code).toBe('SENDER_ATTRIBUTION_MISMATCH');
    expect(answer.error?.message).toContain(`These could not be read: ${broken} (`);
    expect(answer.error?.message).toContain(`; ${empty} (`);
    expect(sends()).toEqual([]);
  });

  it.each([
    ['spaces around its stored address', 'padded'],
    ['no stored project_id', 'no-project-id'],
  ])(
    "still sends from the sender's own root with %s, as its own identity read allows (critic round 1)",
    async (_case, kind) => {
      const sender = await holder(
        'holder',
        kind === 'padded' ? ' rbook://derek/holder ' : 'rbook://derek/holder'
      );
      if (kind === 'no-project-id') {
        const db = new Database(path.join(sender, 'rbook', 'db', 'rbook.sqlite'));
        db.prepare("DELETE FROM metadata WHERE key = 'project_id'").run();
        db.close();
      }
      const answer = await send(sender, [sender]);
      expect(answer.success).toBe(true);
      expect(sends()).toHaveLength(1);
    }
  );

  it('matches a legacy-layout root by the address it stores in the legacy scheme', async () => {
    const root = path.join(tmp, 'legacy');
    const file = seedLegacyMigrationStore(root);
    const db = new Database(file);
    const written = db
      .prepare("UPDATE contexts SET content = ? WHERE id = 'project_identity'")
      .run(
        JSON.stringify({ project_id: 'legacy', [LEGACY.identityAddressKey]: 'cmos://derek/holder' })
      );
    expect(written.changes).toBe(1);
    db.close();
    const sender = await holder('holder', 'rbook://derek/holder');
    const answer = await send(sender, [root]);
    expect(answer.success).toBe(true);
    expect(sends()).toHaveLength(1);
  });
});
