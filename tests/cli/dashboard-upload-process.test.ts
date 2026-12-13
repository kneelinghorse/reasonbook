// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Stop a real setter inside its exclusive section while another process restores or retries.
// ABOUTME: The same local marker must survive process death, a database replacement and a legacy migration.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { once } from 'events';
import { setTimeout as delay } from 'timers/promises';
import { runCli } from '../../src/cli';
import { requireUploadSource } from '../../src/tools/rbook/dashboard-upload-policy';
import { rbookDbSnapshot } from '../../src/tools/rbook/rbook-db-snapshot';
import { rbookDbRestore } from '../../src/tools/rbook/rbook-db-restore';
import { seedRbookDb } from '../helpers/seedRbookDb';
import { seedLegacyMigrationStore } from '../helpers/legacyMigrationStore';
import { migrationAccountHomePreload } from '../helpers/migration-account-home';
import {
  prepareUploadServerSources,
  uploadServerSourceLoader,
} from '../helpers/upload-server-source';

const repo = path.resolve(__dirname, '../..');
let cache: string;
let home: string;
let root: string;
let child: ChildProcess | undefined;
const timeout = 90_000;
const marker = 'dashboard-uploads.off';
const guard = 'dashboard-uploads.lock';

beforeAll(() => {
  cache = prepareUploadServerSources(repo, ['src/cli.ts', 'src/cli/migrate.ts']);
});
afterAll(() => fs.rmSync(cache, { recursive: true, force: true }));
beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-upload-process-')));
  root = path.join(home, 'project');
});
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  child = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

async function apply(mode: string, folder = root) {
  const output: string[] = [];
  const code = await runCli(
    ['config', 'dashboard-upload', mode, '--project-root', folder, '--apply'],
    {
      cwd: home,
      env: { HOME: home, RBOOK_CONFIG_DIR: path.join(home, 'parent') },
      stdout: (line) => output.push(line),
      stderr: (line) => output.push(line),
      readStdin: async () => '',
    }
  );
  return { code, text: output.join('') };
}

async function pauseAt(
  stage: 'detect' | 'readback' | 'preflight' | 'guard' | 'unlink' | 'migration' | 'database'
) {
  const script = path.join(home, 'writer.cjs');
  const ready = path.join(home, 'ready');
  const resume = path.join(home, 'resume');
  fs.writeFileSync(
    script,
    `
${migrationAccountHomePreload(home)}
${uploadServerSourceLoader(cache)}
const [root, ready, resume, stage] = process.argv.slice(2);
const folder = path.join(root, 'rbook', 'db');
function pause() {
  fs.writeFileSync(ready, '');
  const word = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + ${timeout};
  while (!fs.existsSync(resume) && process.ppid !== 1 && Date.now() < until)
    Atomics.wait(word, 0, 0, 10);
  if (!fs.existsSync(resume)) throw new Error('Parent did not resume writer');
}
async function run() {
  if (stage === 'migration') {
    const { cutoverSeams } = require(${JSON.stringify(path.join(repo, 'src/cli/migrate-state.ts'))});
    cutoverSeams.beforeRename = pause;
    const { migrateProject } = require(${JSON.stringify(path.join(repo, 'src/cli/migrate.ts'))});
    const result = await migrateProject({ projectRoot: root, env: process.env, cwd: root, checkProcesses: false, apply: true });
    if (!result.success || !result.data.moved) throw new Error(JSON.stringify(result));
    return;
  }
  if (stage === 'database') {
    const Database = require(${JSON.stringify(require.resolve('better-sqlite3'))});
    const db = new Database(path.join(folder, 'rbook.sqlite'));
    db.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
    pause();
    db.close();
    return;
  }
  if (stage === 'detect') {
    const { RbookDetector } = require(${JSON.stringify(path.join(repo, 'src/intelligence/rbook-detector.ts'))});
    const detector = RbookDetector.getInstance();
    const detect = detector.detect.bind(detector);
    detector.detect = async (...args) => {
      const result = await detect(...args);
      pause();
      return result;
    };
  }
  if (stage === 'readback') {
    // Hold after the marker's last identity read, before returning the observed off value.
    const stat = fs.lstatSync;
    let checks = 0;
    fs.lstatSync = (file, ...args) => {
      const observed = stat(file, ...args);
      if (file === path.join(folder, '${marker}') && ++checks === 2) pause();
      return observed;
    };
  }
  const sync = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    sync(fd);
    if (fs.existsSync(ready)) return;
    if (stage === 'preflight' || (fs.existsSync(path.join(folder, '${guard}')) &&
        (stage === 'guard' || (stage === 'unlink' && !fs.existsSync(path.join(folder, '${marker}')))))) pause();
  };
  require(${JSON.stringify(path.join(repo, 'src/cli.ts'))}).main(['config', 'dashboard-upload', 'inherit', '--project-root', root, '--apply']);
}
run().catch((e) => { process.stderr.write(String(e)); process.exitCode = 1; });
`
  );
  child = spawn(process.execPath, [script, root, ready, resume, stage], {
    cwd: home,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      RBOOK_CONFIG_DIR: path.join(home, 'child'),
      RBOOK_DASHBOARD_URL: 'http://127.0.0.1:9',
      RBOOK_CHECKPOINT_SYNC: 'off',
      RBOOK_SHARED_SYNC: 'off',
    },
  });
  let text = '';
  child.stdout!.on('data', (data) => {
    text += data;
  });
  child.stderr!.on('data', (data) => {
    text += data;
  });
  const finished = once(child, 'close');
  const until = Date.now() + timeout;
  while (!fs.existsSync(ready)) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > until)
      throw new Error('Writer stopped before ' + stage + ': ' + text);
    await delay(10);
  }
  return async (kill = false) => {
    if (kill) child!.kill('SIGKILL');
    else fs.writeFileSync(resume, '');
    const [code, signal] = await finished;
    return { code, signal, text };
  };
}

it.each([['off'], ['inherit', 'off']])(
  'an inherit suspended in directory sync cannot undo a completed %j sequence',
  async (...modes) => {
    const folder = path.dirname(seedRbookDb(root));
    expect((await apply('off')).code).toBe(0);
    const finish = await pauseAt('preflight');
    for (const mode of modes) expect((await apply(mode)).code).toBe(0);
    const replacement = fs.lstatSync(path.join(folder, marker)).ino;
    expect(await finish()).toMatchObject({ code: 1, text: expect.stringMatching(/changed/i) });
    expect(fs.lstatSync(path.join(folder, marker)).ino).toBe(replacement);
    expect(fs.existsSync(path.join(folder, guard))).toBe(false);
    expect(() => requireUploadSource(root)).toThrow(/off/);
  }
);

it.each([
  ['readback', ['off']],
  ['readback', ['inherit', 'off']],
  ['detect', ['off']],
] as const)('serializes a suspended inherit at %s against %j', async (stage, modes) => {
  const folder = path.dirname(seedRbookDb(root));
  if (stage === 'readback') expect((await apply('off')).code).toBe(0);
  const finish = await pauseAt(stage);
  const attempts = [];
  for (const mode of modes) attempts.push(await apply(mode));
  const original = await finish();
  for (const result of attempts) {
    expect(result).toMatchObject({ code: 1, text: expect.stringContaining(guard) });
  }
  expect(original).toMatchObject({
    code: 0,
    text: expect.stringContaining('Saved setting: inherit'),
  });
  expect(fs.existsSync(path.join(folder, guard))).toBe(false);
  expect((await apply('off')).code).toBe(0);
  expect(() => requireUploadSource(root)).toThrow(/off/);
});

it.each(['--help', '-h'])(
  'the packaged bin reserves %s for standalone help, never an apply operand',
  (flag) => {
    const loader = path.join(home, 'bin-loader.cjs');
    fs.writeFileSync(loader, uploadServerSourceLoader(cache));
    const bin = path.join(repo, 'src/bin.ts');
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ['--require', loader, bin, 'config', ...args], {
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH, RBOOK_CONFIG_DIR: path.join(home, 'bin') },
        encoding: 'utf8',
        timeout,
      });
    expect(run('dashboard-upload', flag)).toMatchObject({
      status: 0,
      stdout: expect.stringContaining('Usage: reasonbook'),
      stderr: '',
    });
    expect(run('dashboard-upload', 'off', '--apply', '--project-root', flag)).toMatchObject({
      status: 1,
      stdout: '',
      stderr: expect.stringContaining('--project-root'),
    });
    expect(run('--project-root', root, 'dashboard-upload', flag)).toMatchObject({
      status: 1,
      stdout: '',
      stderr: expect.stringContaining('--project-root'),
    });
  }
);

it('a stale inherit cannot erase protection after a real in-place snapshot restore', async () => {
  const dbPath = seedRbookDb(root);
  const folder = path.dirname(dbPath);
  const alias = path.join(home, 'alias');
  fs.symlinkSync(root, alias);
  const snapshot = await rbookDbSnapshot({ projectRoot: root });
  const snapshotId = snapshot.data?.createdSnapshot?.id;
  expect(snapshotId).toBeDefined();
  expect(await apply('off')).toMatchObject({ code: 0 });
  const before = fs.statSync(dbPath).ino;
  const finish = await pauseAt('guard');
  expect(fs.lstatSync(path.join(folder, guard)).mode & 0o777).toBe(0o700);
  expect(await apply('off', alias)).toMatchObject({
    code: 1,
    text: expect.stringContaining(guard),
  });
  const restored = await rbookDbRestore({
    projectRoot: root,
    snapshotId: snapshotId!,
    confirm: true,
  });
  expect(restored).toMatchObject({ success: true });
  expect(fs.statSync(dbPath).ino).not.toBe(before);
  expect(await apply('off', alias)).toMatchObject({
    code: 1,
    text: expect.stringContaining(guard),
  });
  expect(await finish()).toMatchObject({ code: 1, text: expect.stringMatching(/uncertain/i) });
  expect(fs.existsSync(path.join(folder, guard))).toBe(false);
  expect(() => requireUploadSource(alias)).toThrow(/off/);
  expect(await apply('off', alias)).toMatchObject({
    code: 0,
    text: expect.stringMatching(/unchanged/i),
  });
  expect(fs.readFileSync(path.join(folder, marker), 'utf8')).toBe(
    'Reasonbook dashboard uploads off\n'
  );
  expect(await apply('inherit')).toMatchObject({ code: 0 });
  expect(await apply('off')).toMatchObject({ code: 0 });
  expect(() => requireUploadSource(root)).toThrow(/off/);
});

it('a killed inherit stays blocked even when its marker is already gone', async () => {
  const folder = path.dirname(seedRbookDb(root));
  expect((await apply('off')).code).toBe(0);
  const finish = await pauseAt('unlink');
  expect(fs.existsSync(path.join(folder, marker))).toBe(false);
  expect(() => requireUploadSource(root)).toThrow(/lock/);
  expect(await finish(true)).toMatchObject({ signal: 'SIGKILL' });
  for (const mode of ['off', 'inherit']) {
    expect(await apply(mode)).toMatchObject({ code: 1, text: expect.stringMatching(/offline/i) });
    expect(() => requireUploadSource(root)).toThrow(/lock/);
  }
});

it('refuses during migration and finds the exact same marker in the renamed record afterwards', async () => {
  const old = path.dirname(seedLegacyMigrationStore(root));
  expect((await apply('off')).code).toBe(0);
  const inode = fs.lstatSync(path.join(old, marker)).ino;
  const finish = await pauseAt('migration');
  expect(await apply('inherit')).toMatchObject({ code: 1, text: expect.stringMatching(/migrat/i) });
  expect(await finish()).toMatchObject({ code: 0 });
  expect(fs.lstatSync(path.join(root, 'rbook', 'db', marker)).ino).toBe(inode);
  expect(() => requireUploadSource(root)).toThrow(/off/);
  expect((await apply('inherit')).code).toBe(0);
  expect(requireUploadSource(root).dbPath).toBe(path.join(root, 'rbook', 'db', 'rbook.sqlite'));
});

it('a busy database cannot be assumed to have the identity chosen by the owner', async () => {
  const folder = path.dirname(seedRbookDb(root));
  const finish = await pauseAt('database');
  expect(await apply('off')).toMatchObject({ code: 1, text: expect.stringMatching(/locked/i) });
  expect(fs.existsSync(path.join(folder, marker))).toBe(false);
  expect(await finish()).toMatchObject({ code: 0 });
  expect((await apply('off')).code).toBe(0);
});
