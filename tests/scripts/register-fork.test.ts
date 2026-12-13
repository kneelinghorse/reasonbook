// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Run the independent registration script in a private home against a loopback listener.
// ABOUTME: Its live file cannot bypass a project veto or turn a client-open failure into success.

import { afterEach, beforeEach, expect, it } from '@jest/globals';
import { spawn } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { seedRbookDb } from '../helpers/seedRbookDb';

let home: string;
let root: string;
let file: string;
let server: http.Server;
let refuseAfterOff: boolean;
let requests: Array<{ url: string; record: boolean }>;
const secret = 'scratch-fork-private-marker';
const off = () =>
  fs.writeFileSync(
    path.join(path.dirname(file), 'dashboard-uploads.off'),
    'Reasonbook dashboard uploads off\n'
  );

beforeEach(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-fork-')));
  root = path.join(home, 'project');
  file = seedRbookDb(root, { projectName: 'Fork', description: secret });
  requests = [];
  refuseAfterOff = false;
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: req.url!, record: Buffer.concat(chunks).includes(secret) });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/auth/login') {
        off();
        res.end(
          JSON.stringify({
            data: {
              token: 'fork-token',
              user: { id: 'tester' },
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          })
        );
      } else if (refuseAfterOff) {
        off();
        res.writeHead(500).end(
          JSON.stringify({
            error: 'Upload unsuccessful',
            hint: 'Delete the old project and close again.',
          })
        );
      } else {
        res.end(
          JSON.stringify({ data: { slug: 'fork', projectId: 'fork-project', keyId: 'test' } })
        );
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
});

async function run(auth: 'key' | 'login' | 'review' = 'key') {
  const child = spawn(
    process.execPath,
    [
      '-r',
      path.resolve('tests/helpers/ts-register.js'),
      '-e',
      'require(process.argv[1])',
      path.resolve('scripts/register-fork.ts'),
    ],
    {
      cwd: root,
      env: {
        HOME: home,
        RBOOK_DASHBOARD_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        // This maintenance command still runs with checkpoint scheduling disabled.
        RBOOK_CHECKPOINT_SYNC: 'off',
        ...(auth === 'review' ? { RBOOK_AGENT_ROLE: 'review' } : {}),
        ...(auth === 'login'
          ? { RBOOK_DASHBOARD_USER: 'user', RBOOK_DASHBOARD_PASSWORD: 'fake' }
          : { RBOOK_DASHBOARD_API_KEY: 'test-key' }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const [code] = await once(child, 'close');
  return { code, output };
}

it('refuses an opted-out project before a request and sends that record only after explicit inheritance', async () => {
  off();
  const refused = await run();
  expect(refused.code).toBe(1);
  expect(refused.output).toMatch(/FAILED .*upload.*off/i);
  expect(requests).toEqual([]);
  fs.unlinkSync(path.join(path.dirname(file), 'dashboard-uploads.off'));
  const confirmed = await run();
  expect(confirmed.output).toContain('SUCCESS slug=fork');
  expect(confirmed.code).toBe(0);
  expect(requests).toEqual([{ url: '/api/projects/register-new', record: true }]);
  const db = new Database(file, { readonly: true });
  try {
    expect(db.prepare("SELECT value FROM metadata WHERE key='dashboard_registered'").get()).toEqual(
      { value: 'true' }
    );
  } finally {
    db.close();
  }
});

it('checks the actual legacy source again after login and withholds the live file', async () => {
  fs.renameSync(path.join(root, 'rbook'), path.join(root, 'cmos'));
  file = path.join(root, 'cmos/db/cmos.sqlite');
  fs.renameSync(path.join(root, 'cmos/db/rbook.sqlite'), file);
  const result = await run('login');
  expect(requests).toEqual([{ url: '/api/auth/login', record: false }]);
  expect(result.code).toBe(1);
  expect(result.output).toMatch(/FAILED .*upload.*off/i);
});

it('does not register from a read-only session', async () => {
  const result = await run('review');
  expect(result.code).toBe(1);
  expect(result.output).toMatch(/FAILED .*read.only/i);
  expect(requests).toEqual([]);
});

it('fails nonzero when withClientAsync returns an unsuccessful open without throwing', async () => {
  fs.writeFileSync(file, Buffer.alloc(4096, 1));
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.output).toMatch(/FAILED .*database/i);
  expect(requests).toEqual([]);
});

it('keeps the admitted registration refusal without printing a stale hint after off', async () => {
  refuseAfterOff = true;
  const result = await run();
  expect(requests).toEqual([{ url: '/api/projects/register-new', record: true }]);
  expect(result.code).toBe(1);
  expect(result.output).not.toMatch(/delete the old|close again/i);
  expect(result.output).toMatch(/FAILED .*HTTP 500.*uploads are off/i);
});
