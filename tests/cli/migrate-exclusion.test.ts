// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises the shared migration coordinator in separate processes and shell environments.
// ABOUTME: Checks stable file identity, unsafe paths and recovery by a later process after death.
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setTimeout as delay } from 'timers/promises';
import { migrationCoordinatorPath } from '../../src/cli/migrate-exclusion';
import { LEGACY } from '../../src/intelligence/legacy-compat';
import { seedLegacyMigrationStore } from '../helpers/legacyMigrationStore';
import { migrationAccountHomePreload } from '../helpers/migration-account-home';
import {
  prepareUploadServerSources,
  uploadServerSourceLoader,
} from '../helpers/upload-server-source';

const repo = path.resolve(__dirname, '../..');
const legacyRules = 'Use cmos_review.\n';
const guard = '.rbook-migration.lock';
const journal = '.rbook-migration.json';
const timeout = 120_000;
const describeUnix = process.getuid === undefined ? describe.skip : describe;

describeUnix('migration exclusion under the operating-system account home', () => {
  let compiled: string;
  let scratch: string;
  let accountHome: string;
  let script: string;
  let running: ChildProcess | undefined;

  beforeAll(() => {
    compiled = prepareUploadServerSources(repo, ['src/cli/migrate.ts']);
  });
  afterAll(() => fs.rmSync(compiled, { recursive: true, force: true }));
  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migration-account-'));
    accountHome = path.join(scratch, 'account');
    fs.mkdirSync(accountHome, { mode: 0o700 });
    script = path.join(scratch, 'migrate.cjs');
    fs.writeFileSync(
      script,
      `${migrationAccountHomePreload(accountHome)}
${uploadServerSourceLoader(compiled)}
const [action, root, ready] = process.argv.slice(2);
const { migrateConfig } = require(${JSON.stringify(path.join(repo, 'src/cli/migrate-config.ts'))});
const { migrateProject } = require(${JSON.stringify(path.join(repo, 'src/cli/migrate.ts'))});
const { recoverMigration } = require(${JSON.stringify(path.join(repo, 'src/cli/migrate-rollback.ts'))});
const { cutoverSeams } = require(${JSON.stringify(path.join(repo, 'src/cli/migrate-state.ts'))});
function pauseAfterLock() {
  fs.writeFileSync(ready, '');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + ${timeout};
  while (process.ppid !== 1 && Date.now() < until) Atomics.wait(wait, 0, 0, 20);
  throw new Error('Fixture did not stop the paused migration');
}
async function run() {
  if (action === 'recover') return { success: true, recovered: recoverMigration(root) };
  if (action === 'config') {
    // The fixture owns no record runtimes. Keep other sessions out of this coordinator test.
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => command === 'ps'
      ? { status: 0, stdout: '', stderr: '' }
      : spawnSync(command, args, options);
    if (ready) {
      const lstat = fs.lstatSync;
      const journal = path.join(process.env.HOME, '.config', '.rbook-config-migration.json');
      fs.lstatSync = (file, ...args) => {
        if (file === journal) pauseAfterLock();
        return lstat(file, ...args);
      };
    }
    return migrateConfig(process.env, true);
  }
  if (ready) cutoverSeams.beforeRename = pauseAfterLock;
  return migrateProject({
    projectRoot: root,
    env: process.env,
    checkProcesses: false,
    cwd: root,
    apply: action !== 'preview',
    docsOnly: action === 'docs',
  });
}
run().then(
  (result) => process.stdout.write(JSON.stringify(result)),
  (error) => process.stdout.write(JSON.stringify({ success: false, error: { message: error.message } }))
);
`
    );
  });

  async function stopHolder() {
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const exited = once(running, 'exit');
    running.kill('SIGKILL');
    await expect(exited).resolves.toEqual([null, 'SIGKILL']);
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    await stopHolder();
    running = undefined;
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function shell(name: string, configHome?: string) {
    const home = configHome ?? path.join(scratch, `home-${name}`);
    const temp = path.join(scratch, `temp-${name}`);
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(temp, { recursive: true });
    return {
      HOME: home,
      TMPDIR: temp,
      PATH: process.env.PATH,
      ...(configHome ? {} : { RBOOK_CONFIG_DIR: path.join(scratch, `config-${name}`) }),
      RBOOK_CHECKPOINT_SYNC: 'off',
      GIT_CONFIG_NOSYSTEM: '1',
    };
  }

  function project(name: string) {
    const root = path.join(scratch, name);
    seedLegacyMigrationStore(root);
    fs.writeFileSync(path.join(root, 'AGENTS.md'), legacyRules);
    return root;
  }

  function git(root: string, ...args: string[]) {
    const result = spawnSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'user.name=Migration Test',
        '-c',
        'user.email=migrate@example.test',
        ...args,
      ],
      { env: shell('git'), encoding: 'utf8', timeout }
    );
    expect([result.status, result.stderr]).toEqual([0, '']);
  }

  function run(action: string, root: string, env = shell('contender')) {
    const child = spawnSync(process.execPath, [script, action, root], {
      env,
      cwd: env.TMPDIR,
      encoding: 'utf8',
      timeout,
    });
    expect([child.error, child.status, child.stderr]).toEqual([undefined, 0, '']);
    return JSON.parse(child.stdout);
  }

  async function hold(action: string, root: string, env = shell('holder')) {
    const ready = path.join(scratch, 'ready');
    running = spawn(process.execPath, [script, action, root, ready], {
      env,
      cwd: env.TMPDIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    running.stdout?.on('data', (chunk) => (output += String(chunk)));
    running.stderr?.on('data', (chunk) => (output += String(chunk)));
    const until = Date.now() + timeout;
    while (!fs.existsSync(ready)) {
      if (running.exitCode !== null || running.signalCode !== null || Date.now() > until)
        throw new Error(`Migration did not reach its guarded checkpoint: ${output}`);
      await delay(20);
    }
  }

  function coordinatorFile(root: string) {
    const { dev, ino } = fs.statSync(root, { bigint: true });
    const key = createHash('sha256').update(`${dev}:${ino}`).digest('hex');
    return path.join(accountHome, '.reasonbook-migration-locks', `${key}.sqlite`);
  }

  function expectBusy(result: { success: boolean; error?: { message: string } }) {
    expect(result).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('Another migration owns') },
    });
  }

  it('excludes apply, docs-only and standalone recovery across aliases until a moving process dies', async () => {
    const root = project('project');
    const alias = path.join(scratch, 'alias');
    fs.symlinkSync(root, alias, 'dir');
    const rules = path.join(root, 'AGENTS.md');
    const separate = path.join(scratch, 'separate-worktree');
    git(root, 'init', '-q');
    git(root, 'add', 'AGENTS.md');
    git(root, 'commit', '-qm', 'fixture base');
    git(root, 'worktree', 'add', '--quiet', '--detach', separate);
    seedLegacyMigrationStore(separate);
    await hold('project', root);
    const receipt = fs.readFileSync(path.join(root, journal));

    expectBusy(run('docs', alias));
    expectBusy(run('project', alias));
    expectBusy(run('recover', alias));
    const caseAlias = path.join(scratch, 'PROJECT');
    if (fs.existsSync(caseAlias)) expectBusy(run('docs', caseAlias));
    expect(run('preview', alias)).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('migration is in progress or needs recovery') },
    });
    expect(fs.readFileSync(rules, 'utf8')).toBe(legacyRules);
    expect(fs.readFileSync(path.join(root, journal))).toEqual(receipt);
    expect(run('docs', separate)).toMatchObject({ success: true });
    expect(fs.readFileSync(path.join(separate, 'AGENTS.md'), 'utf8')).toBe('Use rbook_review.\n');

    const file = coordinatorFile(root);
    const held = fs.lstatSync(file, { bigint: true });
    await stopHolder();
    expect(run('recover', alias)).toEqual({ success: true, recovered: true });
    expect(fs.existsSync(path.join(root, guard))).toBe(false);
    expect(fs.existsSync(path.join(root, journal))).toBe(false);
    expect(run('project', alias)).toMatchObject({ success: true, data: { moved: true } });
    expect(fs.lstatSync(file, { bigint: true }).ino).toBe(held.ino);
    expect(held.mode & 0o777n).toBe(0o600n);
    expect(fs.lstatSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it('takes the same config-parent lock through two HOME spellings before reading recovery', async () => {
    const home = path.join(scratch, 'real-shell-home');
    const alias = path.join(scratch, 'aliased-shell-home');
    const parent = path.join(home, '.config');
    const source = path.join(parent, LEGACY.configDirectory);
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'fixture'), 'cfg');
    fs.symlinkSync(home, alias, 'dir');
    await hold('config', parent, shell('config-holder', home));

    expectBusy(run('config', parent, shell('config-contender', alias)));
    expect(fs.readdirSync(parent)).toEqual([LEGACY.configDirectory]);
    await stopHolder();
    expect(run('config', parent, shell('config-contender', alias))).toMatchObject({
      success: true,
      data: { moved: true },
    });
    expect(fs.readFileSync(path.join(parent, 'rbook', 'fixture'), 'utf8')).toBe('cfg');
    expect(fs.existsSync(coordinatorFile(parent))).toBe(true);
  });

  it('previews without creating a coordinator directory', () => {
    const root = project('project');
    expect(run('preview', root)).toMatchObject({ success: true, data: { dryRun: true } });
    expect(fs.readdirSync(accountHome)).toEqual([]);
  });

  it.each([
    'account-home mode',
    'directory link',
    'directory mode',
    'coordinator link',
    'coordinator mode',
    'coordinator hard link',
    'coordinator directory',
    'journal link',
  ])('names the unsafe %s before an apply changes documents', (kind) => {
    const root = project('project');
    const file = coordinatorFile(root);
    const locks = path.dirname(file);
    const missing = path.join(scratch, 'dangling-target');
    const occupied = path.join(scratch, 'other-file');
    let offending = file;
    if (kind === 'account-home mode') {
      offending = accountHome;
      fs.chmodSync(accountHome, 0o777);
    } else if (kind === 'directory link') {
      offending = locks;
      fs.symlinkSync(missing, locks);
    } else if (kind === 'directory mode') {
      offending = locks;
      fs.mkdirSync(locks, { mode: 0o755 });
    } else {
      fs.mkdirSync(locks, { mode: 0o700 });
      if (kind === 'coordinator link') fs.symlinkSync(missing, file);
      if (kind === 'coordinator mode') fs.writeFileSync(file, '', { mode: 0o644 });
      if (kind === 'coordinator hard link') {
        fs.writeFileSync(occupied, 'owner bytes', { mode: 0o600 });
        fs.linkSync(occupied, file);
      }
      if (kind === 'coordinator directory') fs.mkdirSync(file, { mode: 0o700 });
      if (kind === 'journal link') {
        offending = `${file}-journal`;
        fs.symlinkSync(missing, offending);
      }
    }
    expect(run('docs', root)).toMatchObject({
      success: false,
      error: { message: expect.stringContaining(offending) },
    });
    expect(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toBe(legacyRules);
    expect(fs.lstatSync(offending)).toBeDefined();
    expect(fs.existsSync(missing)).toBe(false);
    if (kind === 'coordinator hard link')
      expect(fs.readFileSync(occupied, 'utf8')).toBe('owner bytes');
  });

  it('keeps adjacent inode identities distinct beyond the safe integer range', () => {
    const first = project('first');
    const second = project('second');
    const account = os.userInfo();
    jest.spyOn(os, 'userInfo').mockReturnValue({ ...account, homedir: accountHome });
    const stat = fs.statSync;
    const large = 2n ** 53n;
    jest.spyOn(fs, 'statSync').mockImplementation(((file, options) => {
      const value = stat(file, options);
      if (file === first || file === second) {
        const ino = file === first ? large : large + 1n;
        return { ...value, isDirectory: () => true, ino: options?.bigint ? ino : Number(ino) };
      }
      return value;
    }) as typeof fs.statSync);
    expect(migrationCoordinatorPath(first)).not.toBe(migrationCoordinatorPath(second));
  });
});
