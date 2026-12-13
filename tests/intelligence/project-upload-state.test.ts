// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Durable upload debt survives processes and is cleared only by its current lease holder.
// ABOUTME: Generation comparisons preserve writes racing a snapshot, even within one millisecond.

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { fork, spawnSync } from 'child_process';
import * as ts from 'typescript';
import {
  UPLOAD_LEASE_MS,
  UPLOAD_PROBE_MS,
  ensureUploadColumns,
  markUploadOwed,
  claimUpload,
  cancelUpload,
  finishUpload,
  readUploadState,
  renewUploadLease,
  claimUploadProbe,
  finishUploadProbe,
} from '../../src/intelligence/project-upload-state';

let db: Database.Database;
let now: number;
beforeEach(() => {
  now = Date.now();
  db = new Database(':memory:');
  db.exec(
    'CREATE TABLE projects(project_id TEXT PRIMARY KEY, archived_at INTEGER, last_synced_at INTEGER)'
  );
  db.prepare('INSERT INTO projects(project_id) VALUES (?)').run('one');
  ensureUploadColumns(db);
});
afterEach(() => db.close());

it('migrates old rows with no pending upload and can be repeated', () => {
  ensureUploadColumns(db);
  expect(readUploadState(db, 'one')).toMatchObject({
    firstOwedAt: null,
    generation: 0,
    blocked: false,
  });
  expect(claimUpload(db, 'one', now, false)).toBeNull();
});

it('waits for five quiet minutes, with a thirty-minute ceiling under continuous writes', () => {
  markUploadOwed(db, 'one', now);
  expect(claimUpload(db, 'one', now + 299999, false)).toBeNull();
  for (let minutes = 4; minutes < 30; minutes += 4)
    markUploadOwed(db, 'one', now + minutes * 60000);
  expect(claimUpload(db, 'one', now + 1799999, false)).toBeNull();
  expect(claimUpload(db, 'one', now + 1800000, false)).not.toBeNull();
});

it('allows one holder, and a stale holder cannot clear its replacement', () => {
  markUploadOwed(db, 'one', now);
  const first = claimUpload(db, 'one', now, true)!;
  expect(claimUpload(db, 'one', now, true)).toBeNull();
  const next = claimUpload(db, 'one', now + 300001, true)!;
  expect(next.token).not.toBe(first.token);
  expect(finishUpload(db, 'one', first, now + 300002, { success: true })).toBe(false);
  expect(readUploadState(db, 'one')?.leaseToken).toBe(next.token);
});

it('retains a write after claim even when the timestamp is identical', () => {
  markUploadOwed(db, 'one', now);
  const lease = claimUpload(db, 'one', now, true)!;
  markUploadOwed(db, 'one', now);
  expect(finishUpload(db, 'one', lease, now + 10, { success: true })).toBe(true);
  expect(readUploadState(db, 'one')).toMatchObject({
    firstOwedAt: now,
    generation: 2,
    lastSyncedAt: now + 10,
  });
  const next = claimUpload(db, 'one', now + 11, true)!;
  finishUpload(db, 'one', next, now + 12, { success: true });
  expect(readUploadState(db, 'one')?.firstOwedAt).toBeNull();
});

it.each([true, false])(
  'a veto undoes the claim exactly, including recovery data from older clients (current stamp: %s)',
  (current) => {
    markUploadOwed(db, 'one', now, true);
    const initial = claimUpload(db, 'one', now, true)!;
    finishUpload(db, 'one', initial, now + 1, {
      success: false,
      pauseReason: 'project-key',
      authFirstFailedAt: now,
      error: 'HTTP 401',
    });
    if (!current) db.exec("UPDATE projects SET upload_last_error='HTTP 403'");
    const before = db.prepare('SELECT * FROM projects').get();
    const retry = claimUpload(db, 'one', now + 2, true)!;
    expect(renewUploadLease(db, 'one', retry.token, now + 3)).toBe(true);
    expect(cancelUpload(db, 'one', retry, now + 4)).toBe(true);
    expect(db.prepare('SELECT * FROM projects').get()).toEqual(before);
    expect(cancelUpload(db, 'one', retry, now + 4)).toBe(false);
  }
);

it('a veto retains marks that raced the claim while leaving earlier debt due', () => {
  markUploadOwed(db, 'one', now);
  const lease = claimUpload(db, 'one', now + 1, true)!;
  markUploadOwed(db, 'one', now + 2, true);
  markUploadOwed(db, 'one', now + 3);
  expect(cancelUpload(db, 'one', lease, now + 4)).toBe(true);
  expect(db.prepare('SELECT * FROM projects').get()).toMatchObject({
    upload_first_owed_at: now,
    upload_generation: 3,
    upload_explicit_generation: 2,
    upload_latest_write_at: now + 3,
    upload_first_after_claim_at: now + 2,
    upload_last_attempt_at: null,
    upload_last_outcome: null,
    upload_recovery_state: null,
    upload_lease_token: null,
  });
  expect(claimUpload(db, 'one', now + 5, false)).not.toBeNull();
});

it('cancellation restores raw NULL recovery columns from an older graph', () => {
  db.exec(`DROP TABLE projects;
    CREATE TABLE projects(project_id TEXT PRIMARY KEY, archived_at INTEGER, last_synced_at INTEGER,
      upload_generation INTEGER, upload_failure_count INTEGER, upload_blocked INTEGER);
    INSERT INTO projects(project_id) VALUES ('one')`);
  ensureUploadColumns(db);
  const before = db.prepare('SELECT * FROM projects').get();
  const lease = claimUpload(db, 'one', now, true)!;
  expect(db.prepare('SELECT upload_failure_count FROM projects').pluck().get()).toBe(0);
  expect(cancelUpload(db, 'one', lease, now + 1)).toBe(true);
  expect(db.prepare('SELECT * FROM projects').get()).toEqual(before);
});

it('cancelling a replacement restores the raced write time without reviving the expired lease', () => {
  const expired = claimUpload(db, 'one', now, true)!;
  markUploadOwed(db, 'one', now + 1);
  expect(cancelUpload(db, 'one', expired, now + 300000)).toBe(false);
  const next = claimUpload(db, 'one', now + 300001, true)!;
  expect(cancelUpload(db, 'one', expired, now + 300002)).toBe(false);
  expect(cancelUpload(db, 'one', next, now + 300003)).toBe(true);
  expect(db.prepare('SELECT * FROM projects').get()).toMatchObject({
    upload_first_after_claim_at: now + 1,
    upload_lease_token: null,
    upload_lease_holder: null,
    upload_lease_expires_at: null,
  });
});

it('a veto cannot roll back a newer recovery outcome, even with the same lease token', () => {
  const lease = claimUpload(db, 'one', now, true)!;
  db.prepare(
    `UPDATE projects SET upload_last_outcome='failed', upload_blocked=1,
    upload_last_error='HTTP 401', upload_pause_reason='project-key', upload_next_check_at=?,
    upload_recovery_state=json_array(upload_last_attempt_at,'failed','HTTP 401',last_synced_at,1)`
  ).run(now + 60000);
  expect(cancelUpload(db, 'one', lease, now + 1)).toBe(true);
  expect(readUploadState(db, 'one')).toMatchObject({
    leaseToken: null,
    lastOutcome: 'failed',
    pauseReason: 'project-key',
    nextCheckAt: now + 60000,
  });
});

it('leaves archived rows untouched even when the cancelling holder still has time left', () => {
  const lease = claimUpload(db, 'one', now, true)!;
  db.prepare('UPDATE projects SET archived_at=?').run(now);
  expect(cancelUpload(db, 'one', lease, now + 1)).toBe(false);
  expect(db.prepare('SELECT upload_lease_token FROM projects').pluck().get()).toBe(lease.token);
});

it('a recovered auth probe resumes automatic debt without an explicit upload', () => {
  markUploadOwed(db, 'one', now);
  const first = claimUpload(db, 'one', now, true)!;
  finishUpload(db, 'one', first, now + 1, {
    success: false,
    error: 'x'.repeat(700),
    blocked: true,
  });
  expect(readUploadState(db, 'one')?.lastError).toHaveLength(500);
  expect(claimUpload(db, 'one', now + 600000, false)).toBeNull();
  const probe = claimUploadProbe(db, 'one', now + 3600001)!;
  expect(finishUploadProbe(db, 'one', probe, now + 3600002, { recovered: true })).toBe(true);
  const automatic = claimUpload(db, 'one', now + 3600003, false)!;
  expect(automatic).not.toBeNull();
  finishUpload(db, 'one', automatic, now + 3600004, { success: true });
  expect(readUploadState(db, 'one')).toMatchObject({
    blocked: false,
    lastError: null,
    firstOwedAt: null,
  });
});

it('starts the next debt window at the first raced write, avoiding a perpetual minute-by-minute cap', () => {
  markUploadOwed(db, 'one', now);
  const lease = claimUpload(db, 'one', now + 1800000, false)!;
  markUploadOwed(db, 'one', now + 1800010);
  markUploadOwed(db, 'one', now + 1800020);
  finishUpload(db, 'one', lease, now + 1800030, { success: true });
  expect(readUploadState(db, 'one')?.firstOwedAt).toBe(now + 1800010);
  expect(claimUpload(db, 'one', now + 1860000, false)).toBeNull();
});

it('renews only a live matching lease and leaves missing/archived projects alone', () => {
  const lease = claimUpload(db, 'one', now, true)!;
  expect(renewUploadLease(db, 'one', lease.token, now + 60000)).toBe(true);
  expect(renewUploadLease(db, 'one', 'wrong', now + 60000)).toBe(false);
  expect(markUploadOwed(db, 'missing', now)).toBe(false);
  db.prepare('UPDATE projects SET archived_at=?').run(now);
  expect(markUploadOwed(db, 'one', now)).toBe(false);
});

function compileWorkerState(directory: string): string {
  for (const name of ['project-upload-state', 'project-upload-reader', 'project-upload-cancel']) {
    fs.writeFileSync(
      path.join(directory, name + '.js'),
      ts.transpileModule(fs.readFileSync(path.resolve('src/intelligence', name + '.ts'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      }).outputText
    );
  }
  return path.join(directory, 'project-upload-state.js');
}

it('cancellation cannot release another process’s replacement token even at the old clock', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-upload-replacement-'));
  const database = path.join(directory, 'registry.sqlite');
  try {
    markUploadOwed(db, 'one', now, true);
    const original = claimUpload(db, 'one', now, true)!;
    await db.backup(database);
    const worker = spawnSync(
      process.execPath,
      [
        '-e',
        `const registry = new (require(process.argv[1]))(process.argv[2]);
       const state = require(process.argv[3]);
       const replacement = state.claimUpload(registry, 'one', Number(process.argv[4]), true);
       process.stdout.write(replacement.token);
       registry.close();`,
        require.resolve('better-sqlite3'),
        database,
        compileWorkerState(directory),
        String(now + 300001),
      ],
      { encoding: 'utf8', timeout: 10000 }
    );
    expect(worker.status).toBe(0);
    expect(worker.stdout).not.toBe(original.token);
    const registry = new Database(database);
    try {
      expect(cancelUpload(registry, 'one', original, now + 1)).toBe(false);
      expect(readUploadState(registry, 'one')?.leaseToken).toBe(worker.stdout);
    } finally {
      registry.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['unclaimed', 'crashed'])(
  'two processes contend for one %s lease and only its holder sends',
  async (initial) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-upload-race-'));
    const database = path.join(directory, 'registry.sqlite');
    markUploadOwed(db, 'one', now - 300001);
    if (initial === 'crashed') {
      const child = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 });
      expect(child.status).toBe(0);
      const lease = claimUpload(db, 'one', now, false)!;
      db.prepare('UPDATE projects SET upload_lease_holder=?').run(
        `${lease.token}:${child.pid}@${os.hostname()}`
      );
    }
    await db.backup(database);
    compileWorkerState(directory);
    const worker = path.join(directory, 'worker.cjs');
    fs.writeFileSync(
      worker,
      `
    const Database = require(process.argv[2]);
    const state = require('./project-upload-state.js');
    const db = new Database(process.argv[3], {timeout:5000});
    process.send('ready');
    process.once('message', () => {
      state.ensureUploadColumns(db);
      const lease = state.claimUpload(db, 'one', Date.now(), false);
      if (!lease) { db.close(); process.exit(0); }
      require('http').get(process.env.RBOOK_DASHBOARD_URL, res => {
        res.resume(); res.on('end', () => { state.finishUpload(db, 'one', lease, Date.now(), {success:true}); db.close(); process.exit(0); });
      }).on('error', () => process.exit(1));
    });
  `
    );
    let uploads = 0;
    const server = http.createServer((_req, response) => {
      uploads++;
      response.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    const children = [0, 1].map(() =>
      fork(worker, [require.resolve('better-sqlite3'), database], {
        silent: true,
        env: {
          ...process.env,
          RBOOK_CONFIG_DIR: directory,
          RBOOK_DASHBOARD_URL: `http://127.0.0.1:${address.port}`,
        },
      })
    );
    const exits = children.map(
      (child) =>
        new Promise<void>((resolve, reject) => {
          child.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`lease worker exited ${code}`))
          );
          child.once('error', reject);
        })
    );
    try {
      await Promise.all(
        children.map(
          (child) => new Promise<void>((resolve) => child.once('message', () => resolve()))
        )
      );
      for (const child of children) child.send('go');
      await Promise.all(exits);
      expect(uploads).toBe(1);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
);

it.each([true, false])(
  'undoes a vetoed attempt but keeps a newer recovery probe (recovered %s)',
  (recovered) => {
    const past = now - 2 * UPLOAD_PROBE_MS;
    markUploadOwed(db, 'one', past, true);
    const prior = claimUpload(db, 'one', past, true)!;
    finishUpload(db, 'one', prior, past + 1, {
      success: false,
      pauseReason: 'project-key',
      authFirstFailedAt: past,
      error: '401',
    });
    const before = readUploadState(db, 'one')!;
    const current = claimUpload(db, 'one', now, true)!;
    // A second process with a clock just across the expiry boundary finishes a probe first.
    const probe = claimUploadProbe(db, 'one', now + UPLOAD_LEASE_MS + 1)!;
    expect(
      finishUploadProbe(db, 'one', probe, probe + 1, {
        recovered,
        pauseReason: 'replaced',
        error: 'replacement',
      })
    ).toBe(true);
    expect(cancelUpload(db, 'one', current, now + UPLOAD_LEASE_MS - 1)).toBe(true);
    expect(readUploadState(db, 'one')).toMatchObject({
      lastAttemptAt: before.lastAttemptAt,
      lastOutcome: before.lastOutcome,
      leaseToken: null,
      blocked: !recovered,
      pauseReason: recovered ? null : 'replaced',
      lastError: recovered ? null : 'replacement',
      failureCount: before.failureCount,
    });
  }
);

it('checks the clock only after acquiring the registry write lock', () => {
  const lease = claimUpload(db, 'one', now, true)!;
  const clock = jest.fn(() => (db.inTransaction ? now + UPLOAD_LEASE_MS : now));
  expect(cancelUpload(db, 'one', lease, clock)).toBe(false);
  expect(clock).toHaveBeenCalledTimes(1);
  expect(readUploadState(db, 'one')!.leaseToken).toBe(lease.token);
});
