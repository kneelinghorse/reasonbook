// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Verify upload authentication and redirect refusals against loopback HTTP listeners.
// ABOUTME: Preserved keys and response evidence distinguish outages from permanent upload holds.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { seedRbookDb } from '../../helpers/seedRbookDb';
import { DashboardClient } from '../../../src/tools/rbook/dashboard-client';
import { requireUploadSource } from '../../../src/tools/rbook/dashboard-upload-policy';
import { uploadFailure } from '../../../src/tools/rbook/dashboard-upload-attempt';

describe('dashboard upload HTTP evidence', () => {
  let server: http.Server;
  let tempDir: string;
  let baseUrl: string;
  let dbPath: string;
  let redirect: { status: number; location: string } | undefined;
  let firstBody: Buffer | undefined;
  let duringLogin: (() => void) | undefined;
  let answer: { status: number; body: string; retryAfter?: string };
  let authorization: Array<string | undefined>;
  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-http-'));
    dbPath = seedRbookDb(tempDir);
    duringLogin = undefined;
    redirect = undefined;
    firstBody = undefined;
    answer = { status: 200, body: JSON.stringify({ success: true, data: {} }) };
    authorization = [];
    server = http.createServer((req, res) => {
      authorization.push(req.headers.authorization);
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        if (redirect) {
          firstBody = Buffer.concat(chunks);
          disable();
          res.writeHead(redirect.status, { location: redirect.location }).end();
          return;
        }
        if (req.url === '/api/auth/login' && duringLogin) {
          duringLogin();
          res.end(
            JSON.stringify({
              data: {
                token: 'jwt',
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
                user: { id: 'test', email: 'test@example.com' },
              },
            })
          );
          return;
        }
        res.writeHead(answer.status, {
          'content-type': 'application/json',
          ...(answer.retryAfter ? { 'retry-after': answer.retryAfter } : {}),
        });
        res.end(answer.body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const invoke = (client: DashboardClient, operation: string, file: string) =>
    operation === 'register'
      ? client.registerProject({
          projectName: 'Record',
          sqlitePath: file,
          source: requireUploadSource(tempDir),
        })
      : client.syncSqliteFile(file, 'record', requireUploadSource(tempDir));

  function disable(): void {
    fs.writeFileSync(
      path.join(path.dirname(dbPath), 'dashboard-uploads.off'),
      'Reasonbook dashboard uploads off\n'
    );
  }

  it('a moved source at the 401 response cancels the probe before opening the missing record', async () => {
    const source = requireUploadSource(tempDir);
    fs.renameSync(dbPath, dbPath + '.previous');
    const error = { code: 'DASHBOARD_AUTH_FAILED', message: 'Authentication failed.' };
    await expect(uploadFailure(tempDir, error, true, source)).rejects.toMatchObject({
      code: 'UPLOAD_POLICY_UNAVAILABLE',
    });
    expect(authorization).toHaveLength(0);
  });

  it.each([
    ['register', 307],
    ['register', 308],
    ['sync', 307],
    ['sync', 308],
  ] as const)(
    'an admitted %s body cannot be replayed by HTTP %i after off',
    async (endpoint, status) => {
      const client = new DashboardClient({ baseUrl, apiKey: 'test-key' });
      let replays = 0;
      let bytes = 0;
      const second = http.createServer((req, res) => {
        replays++;
        req.on('data', (chunk) => {
          bytes += chunk.length;
        });
        req.on('end', () => res.writeHead(403).end());
      });
      await new Promise<void>((resolve) => second.listen(0, '127.0.0.1', resolve));
      try {
        redirect = {
          status,
          location: 'http://127.0.0.1:' + (second.address() as { port: number }).port,
        };
        const result = await invoke(client, endpoint, dbPath);
        expect(authorization).toHaveLength(1);
        expect(firstBody?.includes(fs.readFileSync(dbPath))).toBe(true);
        expect({ replays, bytes }).toEqual({ replays: 0, bytes: 0 });
        expect(result.error?.currentState).toMatchObject({ httpStatus: status });
      } finally {
        second.closeAllConnections();
        await new Promise<void>((resolve) => second.close(() => resolve()));
      }
    }
  );

  it.each(['register', 'sync'])(
    '%s checks the original store after JWT login even with a separate snapshot',
    async (operation) => {
      const client = new DashboardClient({
        baseUrl,
        email: 'test@example.com',
        password: 'local-fixture',
      });
      const snapshot = path.join(tempDir, 'backup.sqlite');
      fs.copyFileSync(dbPath, snapshot);
      duringLogin = disable;
      await expect(invoke(client, operation, snapshot)).rejects.toMatchObject({
        code: 'PROJECT_UPLOAD_OFF',
      });
      expect(authorization).toEqual([undefined]);
    }
  );

  it.each(['register', 'sync'])('%s retains the API key through a transient 401', async (op) => {
    const client = new DashboardClient({ baseUrl, apiKey: 'cmk_original' });
    answer = { status: 401, body: 'unauthorized' };
    const failed = await invoke(client, op, dbPath);
    expect(failed.error?.currentState).toMatchObject({ httpStatus: 401 });
    answer = { status: 200, body: '{}' };
    await invoke(client, op, dbPath);
    expect(authorization).toEqual(['Bearer cmk_original', 'Bearer cmk_original']);
  });

  it('retains the API key from a failed owner GET through the same-client SQLite upload', async () => {
    const client = new DashboardClient({ baseUrl, apiKey: 'cmk_original' });
    answer = {
      status: 401,
      body: JSON.stringify({ success: false, error: 'Temporarily unavailable' }),
    };
    expect((await client.getMyProjects()).error?.code).toBe('DASHBOARD_AUTH_FAILED');
    answer = {
      status: 200,
      body: JSON.stringify({ data: { success: true, counts: {}, errors: [], durationMs: 1 } }),
    };
    expect(
      (await client.syncSqliteFile(dbPath, 'record', requireUploadSource(tempDir))).success
    ).toBe(true);
    expect(authorization).toEqual(['Bearer cmk_original', 'Bearer cmk_original']);
  });

  it.each(['register', 'sync'])(
    '%s distinguishes a dashboard 403 from an intermediary',
    async (op) => {
      const client = new DashboardClient({ baseUrl, apiKey: 'cmk_original' });
      answer = { status: 403, body: JSON.stringify({ success: false, error: 'Wrong project' }) };
      const forbidden = await invoke(client, op, dbPath);
      expect(forbidden.error?.code).toBe('DASHBOARD_FORBIDDEN');
      expect(forbidden.error?.currentState).toMatchObject({
        httpStatus: 403,
        dashboardEnvelope: true,
      });
      answer = { status: 403, body: '<html>Unavailable</html>' };
      const transient = await invoke(client, op, dbPath);
      expect(transient.error?.code).toBe('DASHBOARD_ERROR');
      expect(transient.error?.currentState).toMatchObject({
        httpStatus: 403,
        dashboardEnvelope: false,
      });
      expect(authorization).toEqual(['Bearer cmk_original', 'Bearer cmk_original']);
    }
  );

  it.each([410, 503, 429])('preserves HTTP %i and Retry-After evidence', async (status) => {
    const client = new DashboardClient({ baseUrl, apiKey: 'cmk_original' });
    answer = {
      status,
      body: JSON.stringify({ success: false, error: 'Unavailable', code: 'PROJECT_DELETED' }),
      retryAfter: '120',
    };
    const result = await client.syncSqliteFile(dbPath, 'record', requireUploadSource(tempDir));
    expect(result.error?.currentState).toMatchObject({ httpStatus: status, retryAfterMs: 120_000 });
    expect(result.error?.code).toBe(status === 410 ? 'PROJECT_DELETED' : 'DASHBOARD_ERROR');
  });

  it.each([undefined, 'PROJECT_DELETED'])(
    'a message-route 410 with code %s retains its message failure contract',
    async (code) => {
      const client = new DashboardClient({ baseUrl, apiKey: 'cmk_original' });
      answer = {
        status: 410,
        body: JSON.stringify({
          success: false,
          error: 'The message is no longer available.',
          code,
        }),
      };
      const message = await client.sendMessage({
        targetAddress: 'rbook://recipient/project',
        type: 'notification',
        summary: 'Gone message',
      });
      expect(message.error?.code).toBe('DASHBOARD_ERROR');
      expect(message.error?.currentState).toMatchObject({ httpStatus: 410 });
      answer = {
        status: 200,
        body: JSON.stringify({ data: { success: true, counts: {}, errors: [], durationMs: 1 } }),
      };
      expect(
        (await client.syncSqliteFile(dbPath, 'record', requireUploadSource(tempDir))).success
      ).toBe(true);
      expect(authorization).toEqual(['Bearer cmk_original', 'Bearer cmk_original']);
    }
  );

  it('the owner listing requires dashboard evidence before an HTTP 403 pauses uploads', async () => {
    const client = new DashboardClient({ baseUrl, apiKey: 'cmk_original' });
    answer = { status: 403, body: '<html>Unavailable</html>' };
    expect((await client.getMyProjects()).error?.code).toBe('DASHBOARD_ERROR');
    answer.body = JSON.stringify({ error: 'Wrong project' });
    expect((await client.getMyProjects()).error?.code).toBe('DASHBOARD_FORBIDDEN');
  });
});
