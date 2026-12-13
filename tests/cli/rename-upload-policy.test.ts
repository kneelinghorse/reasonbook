// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The rename PATCH needs its own permission because it precedes the upload lease.
// ABOUTME: A mid-rename refusal identifies committed work and leaves the same command retryable.

import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { once } from 'events';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { DashboardClient } from '../../src/tools/rbook/dashboard-client';
import { renameFixture, type RenameFixture } from '../helpers/rename-fixture';

let f: RenameFixture;
let marker: string;
const off = () => fs.writeFileSync(marker, 'Reasonbook dashboard uploads off\n');
const writes = () => f.requests.filter((r) => r.method !== 'GET' && r.url !== '/api/auth/login');

beforeEach(async () => {
  f = await renameFixture();
  marker = path.join(path.dirname(f.file), 'dashboard-uploads.off');
});
afterEach(async () => {
  await f?.close();
});

function loginAfter(url: string, during: () => void | 'deny') {
  const client = new DashboardClient({ baseUrl: f.base, email: 'tester', password: 'fake' });
  jest.mocked(DashboardClient.fromEnvForProject).mockResolvedValue({
    success: true,
    data: { client, keySource: 'project-scoped', matchedProjectRoot: f.root },
  });
  f.remote.beforeLogin = () => {
    if (f.requests[f.requests.length - 2]?.url === url) return during();
  };
}

it.each(['off', 'malformed', 'review'])('stops %s before remote preflight', async (condition) => {
  if (condition === 'off') off();
  if (condition === 'malformed') fs.writeFileSync(marker, '?');
  if (condition === 'review') process.env.RBOOK_AGENT_ROLE = 'review';
  const before = f.snapshot();
  const state = f.uploadState();
  if (condition !== 'review') expect((await f.run()).code).toBe(1);
  const result = await f.run(['--apply']);
  expect(result.code).toBe(1);
  expect(result.out).toMatch(/upload|read.only/i);
  expect(f.requests).toEqual([]);
  expect(f.snapshot()).toEqual(before);
  expect(f.uploadState()).toEqual(state);
});

it.each(['off', 'replaced', 'denied', 'signed out'])(
  'knows no PATCH was sent when auth returns to a project that is %s',
  async (condition) => {
    loginAfter('/api/projects/directory/public', () => {
      if (condition === 'signed out') return 'deny';
      if (condition === 'denied') {
        off();
        return 'deny';
      }
      if (condition === 'off') off();
      else {
        fs.copyFileSync(f.file, f.file + '.new');
        fs.renameSync(f.file + '.new', f.file);
      }
    });
    const state = f.uploadState();
    const result = await f.run(['--apply']);
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/no rename request was sent/i);
    expect(result.out).not.toMatch(/outcome is unknown/i);
    expect(f.requests.filter((r) => r.url === '/api/projects/mine')).toHaveLength(1);
    expect(writes()).toEqual([]);
    expect(f.uploadState()).toEqual(state);
  }
);

it.each(['normal', 'commit-disconnect'] as const)(
  'an admitted PATCH (%s) can commit after off, without a new upload mark',
  async (mode) => {
    f.remote.beforePatch = off;
    f.remote.patchMode = mode;
    const before = f.snapshot();
    const state = f.uploadState();
    const result = await f.run(['--apply']);
    expect(result.code).toBe(1);
    expect(f.remote.name).toBe('After');
    expect(result.out).toMatch(/dashboard is renamed.*local rename did not finish.*upload/i);
    expect(result.result.error.suggestion).toContain('reasonbook rename');
    expect(f.snapshot()).toEqual(before);
    expect(f.uploadState()).toEqual(state);
    expect(writes().map((r) => r.method)).toEqual(['PATCH']);
    f.remote.beforePatch = undefined;
    f.remote.patchMode = 'normal';
    fs.unlinkSync(marker);
    expect((await f.run(['--apply'])).code).toBe(0);
    expect(f.graph.get('rename-local')?.name).toBe('After');
    expect(f.graph.readUploadState('rename-local')?.lastOutcome).toBe('success');
  }
);

it('reports the confirmed local and registry changes if off stops the confirming upload', async () => {
  loginAfter('/api/projects/rename-remote', off);
  const result = await f.run(['--apply']);
  expect(result.code).toBe(1);
  expect(result.out).toMatch(/dashboard and local store are renamed.*registry.*upload/i);
  expect(result.result.error.suggestion).toContain('reasonbook rename');
  expect(writes().map((r) => r.method)).toEqual(['PATCH']);
  expect(f.graph.get('rename-local')?.name).toBe('After');
  const pending = f.graph.readUploadState('rename-local');
  expect(pending?.firstOwedAt).not.toBeNull();
  expect(pending?.leaseToken).toBeNull();
  f.remote.beforeLogin = undefined;
  fs.unlinkSync(marker);
  expect((await f.run(['--apply'])).code).toBe(0);
  expect(f.graph.readUploadState('rename-local')?.lastOutcome).toBe('success');
});

it.each([307, 308])('cannot replay an admitted PATCH at a %i redirect', async (status) => {
  let replayed = 0;
  const receiver = http.createServer((_req, res) => {
    replayed++;
    res.end('{}');
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  try {
    // The desired name is already remote. Rereading it must not hide the redirect.
    f.remote.name = 'After';
    f.remote.slug = 'after';
    f.remote.patchStatus = status;
    f.remote.patchLocation = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/replay`;
    f.remote.beforePatch = off;
    const before = f.snapshot();
    const result = await f.run(['--apply']);
    expect(replayed).toBe(0);
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/redirect/i);
    expect(f.requests.filter((r) => r.url === '/api/projects/mine')).toHaveLength(1);
    expect(writes().map((r) => r.method)).toEqual(['PATCH']);
    expect(f.snapshot()).toEqual(before);
  } finally {
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
});

it.each([401, 500])(
  'reports an admitted HTTP %i failure after off and conditions retry on owner approval',
  async (status) => {
    f.remote.beforeUpload = off;
    f.remote.uploadStatus = status;
    const result = await f.run(['--apply']);
    expect(writes().map((r) => r.method)).toEqual(['PATCH', 'POST']);
    expect(result.code).toBe(1);
    expect(f.graph.readUploadState('rename-local')?.lastOutcome).toBe('failed');
    expect(result.result.error.message).toMatch(
      /dashboard and local store are renamed.*confirming upload.*failed/i
    );
    expect(result.result.error.message).not.toMatch(/upload was withheld/i);
    expect(result.result.error.suggestion).toMatch(/owner permits uploads.*uploads are off/i);
  }
);

it('keeps an admitted PATCH refusal factual if a veto makes the server hint obsolete', async () => {
  f.remote.beforePatch = off;
  f.remote.patchStatus = 409;
  f.remote.patchHint = 'Delete the old project and close again.';
  const result = await f.run(['--apply']);
  expect(result.code).toBe(1);
  expect(writes().map((r) => r.method)).toEqual(['PATCH']);
  expect(result.out).not.toMatch(/delete the old|close again|no rename request was sent/i);
  expect(result.out).toMatch(/HTTP 409/);
  expect(result.result.error.suggestion).toMatch(/owner permits uploads.*uploads are off/i);
});

it.each([true, false])(
  'preserves confirmed transmission if the lease expires before recording it (off=%s)',
  async (disabled) => {
    f.remote.beforeUpload = () => {
      if (disabled) off();
      f.registry((db) =>
        db
          .prepare("UPDATE projects SET upload_lease_expires_at=? WHERE project_id='rename-local'")
          .run(Date.now() - 1)
      );
    };
    const result = await f.run(['--apply']);
    expect(writes().map((r) => r.method)).toEqual(['PATCH', 'POST']);
    expect(result.code).toBe(1);
    expect(result.result.error.message).toMatch(/accepted.*upload.*could not.*(commit|record)/i);
    expect(result.out).not.toMatch(/confirming upload failed|was withheld/i);
    if (disabled)
      expect(result.result.error.suggestion).toMatch(/owner permits uploads.*uploads are off/i);
    expect(f.graph.readUploadState('rename-local')?.lastSyncedAt).toBeNull();
  }
);

it('suppresses an obsolete listing hint during rename preflight after a veto', async () => {
  f.remote.beforeMine = off;
  const result = await f.run(['--apply']);
  expect(result.code).toBe(1);
  expect(writes()).toEqual([]);
  expect(result.out).not.toMatch(/delete the old|close again/i);
  expect(result.out).toMatch(/HTTP 400.*uploads are off/i);
});
