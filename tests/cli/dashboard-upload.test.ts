// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercise dashboard-upload at CLI dispatch without discovery, telemetry or remote requests.
// ABOUTME: A single explicit folder and its stored identity must survive input and layout checks.

import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { runCli } from '../../src/cli';
import { runConfig } from '../../src/cli/config';
import { firstUnknownOption, unexpectedArgument } from '../../src/cli/usage';
import { CliTelemetry } from '../../src/cli/telemetry';
import { RbookDetector } from '../../src/intelligence/rbook-detector';
import { readUserAuthor } from '../../src/intelligence/user-author';
import { requireUploadSource } from '../../src/tools/rbook/dashboard-upload-policy';
import { seedRbookDb } from '../helpers/seedRbookDb';

jest.mock('../../src/cli/telemetry', () => ({
  CliTelemetry: jest.fn(() => ({ finish: jest.fn(), patch: jest.fn() })),
}));

let home: string;
let root: string;
let dbPath: string;
let marker: string;
let guard: string;
let env: NodeJS.ProcessEnv;
const command = ['config', 'dashboard-upload'];
const target = ['--project-root', 'my project'];
const bytes = 'Reasonbook dashboard uploads off\n';

async function cli(argv: string[], direct = false) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = {
    env,
    cwd: home,
    readStdin: async () => {
      throw new Error('Unexpected input');
    },
    stdout: (line: string) => stdout.push(line),
    stderr: (line: string) => stderr.push(line),
  };
  const code = direct ? await runConfig(argv, io) : await runCli(argv, io);
  return { code, out: stdout.join(''), error: stderr.join('') };
}

beforeEach(() => {
  jest.clearAllMocks();
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-choice-')));
  root = path.join(home, 'my project');
  dbPath = seedRbookDb(root, { projectId: 'my-stored-id' });
  marker = path.join(path.dirname(dbPath), 'dashboard-uploads.off');
  guard = path.join(path.dirname(dbPath), 'dashboard-uploads.lock');
  env = { HOME: home, RBOOK_CONFIG_DIR: path.join(home, 'config'), RBOOK_PROJECT_ROOT: root };
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

it('shows the canonical target and previews without a marker, database, registry or telemetry write', async () => {
  const alias = path.join(home, 'alias');
  fs.symlinkSync(root, alias);
  const before = fs.readFileSync(dbPath);
  const fetch = jest.spyOn(global, 'fetch');
  const detect = jest.spyOn(RbookDetector.getInstance(), 'detect');
  const show = await cli([...command, '--project-root=alias']);
  expect(show).toMatchObject({ code: 0, error: '' });
  expect(show.out).toContain(root);
  expect(show.out).toContain('my-stored-id');
  expect(show.out).toContain('Saved setting: inherit');
  expect(show.out).toMatch(/CLI.+checkpoint.+permitted/i);
  expect(show.out).toMatch(/server.+differ/i);
  expect(show.out).toMatch(/inherit.+does not guarantee/i);
  expect(detect).toHaveBeenCalledWith(alias, { forceRefresh: true });
  const preview = await cli([...command, 'off', ...target]);
  expect(preview.code).toBe(0);
  expect(preview.out).toMatch(/preview.+off.+--apply/i);
  expect(preview.out).toContain('Saved setting: inherit');
  expect(preview.out).toMatch(/older.+restart|restart.+older/i);
  expect(preview.out).toMatch(/already admitted.+after/i);
  expect(preview.out).toMatch(/local.+Git/i);
  expect(fs.readFileSync(dbPath)).toEqual(before);
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(guard)).toBe(false);
  expect(fs.existsSync(env.RBOOK_CONFIG_DIR!)).toBe(false);
  expect(CliTelemetry).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('applies exact local bytes only when asked, and never rewrites an identical setting', async () => {
  const before = fs.readFileSync(dbPath);
  const fetch = jest.spyOn(global, 'fetch');
  const off = await cli([...command, '--apply', 'off', ...target]);
  expect(off).toMatchObject({ code: 0, error: '' });
  expect(off.out).toContain('Saved setting: off');
  expect(off.out).toMatch(/applied/i);
  expect(fs.readFileSync(marker, 'utf8')).toBe(bytes);
  const state = fs.lstatSync(marker, { bigint: true });
  expect(state.mode & 0o777n).toBe(0o600n);
  expect(fs.existsSync(guard)).toBe(false);
  expect(() => requireUploadSource(root)).toThrow(/off/);
  const repeat = await cli(['dashboard-upload', 'off', ...target, '--apply'], true);
  expect(repeat).toMatchObject({ code: 0, out: expect.stringMatching(/unchanged/i) });
  expect(fs.lstatSync(marker, { bigint: true })).toMatchObject({
    ino: state.ino,
    mtimeNs: state.mtimeNs,
    ctimeNs: state.ctimeNs,
  });
  const preview = await cli([...command, 'inherit', ...target]);
  expect(preview.out).toContain('Saved setting: off');
  expect(preview.out).toMatch(/entire record.+while off/i);
  expect(preview.out).toMatch(/queued/i);
  expect(preview.out).toMatch(/agent.+(owner|person)/i);
  expect(fs.readFileSync(marker, 'utf8')).toBe(bytes);
  const restored = await cli([...command, 'inherit', ...target, '--apply']);
  expect(restored).toMatchObject({
    code: 0,
    out: expect.stringContaining('Saved setting: inherit'),
  });
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(guard)).toBe(false);
  expect(requireUploadSource(root).dbPath).toBe(dbPath);
  expect(fs.readFileSync(dbPath)).toEqual(before);
  expect(CliTelemetry).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('reports the checkpoint switch in this process, including legacy settings and explicit clears', async () => {
  env.CMOS_CHECKPOINT_SYNC = ' no ';
  expect((await cli([...command, ...target])).out).toMatch(/CLI.+checkpoint.+off/i);
  env.RBOOK_CHECKPOINT_SYNC = '';
  expect((await cli([...command, ...target])).out).toMatch(/CLI.+checkpoint.+permitted/i);
  for (const value of [' OFF ', 'False', '0', 'no']) {
    env.RBOOK_CHECKPOINT_SYNC = value;
    expect((await cli([...command, 'inherit', ...target, '--apply'])).out).toMatch(
      /CLI.+checkpoint.+off/i
    );
  }
});

it('rejects malformed requests before discovery, even when a default project exists', async () => {
  const detect = jest.spyOn(RbookDetector.getInstance(), 'detect');
  for (const args of [
    [],
    ['off'],
    ['off', '--project-root'],
    ['off', '--apply', '--project-root', '--help'],
    ['off', '--apply', '--project-root', '-h'],
    ['off', ...target, '--apply', '--help'],
    ['--project-root='],
    ['--project-root', '  '],
    ['--project-root', '--apply'],
    ['--apply', ...target],
    ['--apply', 'true', ...target],
    ['--apply=false', 'off', ...target],
    ['--apply=true', 'off', ...target],
    ['off', ...target, '--apply', '--apply'],
    ['off', ...target, '--apply', 'true'],
    ['inherit', ...target, '--project-root=second'],
    ['off', ...target, ...target],
    ['off', ...target, 'inherit'],
    ['off', 'off', ...target],
    ['off', ...target, '--other'],
    ['on', ...target],
    ['Off', ...target],
    ['author', ...target],
    ['-z', ...target],
    ['off', '--project-root', 'missing/../my project', '--apply'],
    ['off', '--project-root', 'other\\..\\my project', '--apply'],
  ]) {
    const answer = await cli([...command, ...args]);
    expect({ args, ...answer }).toMatchObject({
      code: 1,
      out: '',
      error: expect.stringContaining('--project-root'),
    });
  }
  expect(detect).not.toHaveBeenCalled();
  expect(CliTelemetry).not.toHaveBeenCalled();
  expect(fs.existsSync(marker)).toBe(false);
});

it('an ambiguous root operand cannot route a malformed policy request through telemetry', async () => {
  seedRbookDb(path.join(home, 'dashboard-upload'));
  const prefix = ['config', '--project-root', 'dashboard-upload'];
  for (const args of [[], ['off'], ['inherit'], ['other']]) {
    expect((await cli([...prefix, ...args])).code).toBe(1);
    expect(CliTelemetry).not.toHaveBeenCalled();
  }
  expect((await cli([...prefix, 'author', 'Two', 'Words'])).code).toBe(0);
  expect(readUserAuthor(env)).toBe('Two Words');
});

it('a read-only SQLite open that creates WAL sidecars cannot look like a competing setter', async () => {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.close();
  const before = fs.readFileSync(dbPath);
  expect(fs.existsSync(dbPath + '-wal')).toBe(false);
  for (const mode of ['off', 'inherit']) {
    expect(await cli([...command, mode, ...target, '--apply'])).toMatchObject({
      code: 0,
      error: '',
    });
    expect(fs.readFileSync(dbPath)).toEqual(before);
  }
});

it('cannot normalize an alias/.. into a different valid store, or look above an explicit child', async () => {
  const other = path.join(home, 'other');
  const second = seedRbookDb(other, { projectId: 'second-id' });
  const child = path.join(root, 'child');
  fs.mkdirSync(child);
  fs.symlinkSync(child, path.join(other, 'alias'));
  for (const value of ['other/alias/..', child, 'absent']) {
    expect((await cli([...command, 'off', '--project-root', value, '--apply'])).code).toBe(1);
  }
  expect(CliTelemetry).not.toHaveBeenCalled();
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(path.join(path.dirname(second), 'dashboard-uploads.off'))).toBe(false);
  expect(fs.existsSync(path.join(home, 'absent'))).toBe(false);
});

it('keeps help, the positional rule and multi-word author names independent of --apply', async () => {
  const help = await cli([...command, '--help']);
  expect(help.code).toBe(0);
  expect(help.out).toMatch(/config dashboard-upload.+--project-root/);
  expect(help.out).toMatch(/off.+inherit.+--apply/);
  expect(
    unexpectedArgument('config', ['dashboard-upload', 'off', ...target, '--apply'])
  ).toBeNull();
  expect(unexpectedArgument('config', ['dashboard-upload', 'off', 'extra'])).toMatch(/unexpected/);
  expect(firstUnknownOption('config', ['dashboard-upload', 'off', '--apply'])).toBeNull();
  expect((await cli(['config', 'author', 'Two', 'Words', '--apply'])).code).toBe(1);
  expect(readUserAuthor(env)).toBeNull();
  expect((await cli(['config', 'author', 'Two', 'Words', 'dashboard-upload'])).code).toBe(0);
  expect(readUserAuthor(env)).toBe('Two Words dashboard-upload');
});

it('refuses the directory edition and read-only applies before discovery, while allowing a review preview', async () => {
  const detect = jest.spyOn(RbookDetector.getInstance(), 'detect');
  env.RBOOK_EDITION = 'directory';
  expect((await cli([...command, ...target])).error).toMatch(/full plugin/);
  expect((await cli(['dashboard-upload', 'off', ...target, '--apply'], true)).code).toBe(1);
  delete env.RBOOK_EDITION;
  env.RBOOK_AGENT_ROLE = 'review';
  expect((await cli([...command, 'off', ...target, '--apply'])).error).toMatch(/read-only/i);
  expect(detect).not.toHaveBeenCalled();
  expect((await cli([...command, 'off', ...target])).code).toBe(0);
  expect(CliTelemetry).not.toHaveBeenCalled();
  expect(fs.existsSync(marker)).toBe(false);
});

it('rejects a foreign or identity-less store and accepts a repaired older copy on the next call', async () => {
  fs.unlinkSync(dbPath);
  const db = new Database(dbPath);
  const apply = () => cli([...command, 'off', ...target, '--apply']);
  try {
    db.exec(
      "CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT); INSERT INTO metadata VALUES ('project_id', 'foreign')"
    );
    expect((await apply()).code).toBe(1);
    db.exec(
      'DROP TABLE metadata; CREATE TABLE missions(id); CREATE TABLE sessions(id); CREATE TABLE contexts(id)'
    );
    expect((await apply()).code).toBe(1);
    db.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT)');
    for (const bad of [null, '  ', '', Buffer.from('bogus')]) {
      db.prepare("INSERT OR REPLACE INTO metadata VALUES ('project_id', ?)").run(bad);
      expect((await apply()).code).toBe(1);
      expect(db.prepare("SELECT value FROM metadata WHERE key='project_id'").pluck().get()).toEqual(
        bad
      );
      expect(fs.existsSync(marker)).toBe(false);
    }
    db.exec(
      "INSERT OR REPLACE INTO metadata VALUES ('project_id', 'repaired'), ('replica_id', 'member-copy')"
    );
    expect(await apply()).toMatchObject({ code: 0, out: expect.stringContaining('repaired') });
    expect(fs.readFileSync(marker, 'utf8')).toBe(bytes);
  } finally {
    db.close();
  }
});

it('binds the root alias before asynchronous detection and refuses a retargeted alias', async () => {
  const alias = path.join(home, 'alias');
  const other = path.join(home, 'other');
  const second = seedRbookDb(other, { projectId: 'my-stored-id' });
  fs.symlinkSync(root, alias);
  const detector = RbookDetector.getInstance();
  const detect = detector.detect.bind(detector);
  jest.spyOn(detector, 'detect').mockImplementation(async (...args) => {
    const detected = await detect(...args);
    fs.unlinkSync(alias);
    fs.symlinkSync(other, alias);
    return detected;
  });
  const answer = await cli([
    'config',
    '--project-root',
    'alias',
    'dashboard-upload',
    'off',
    '--apply',
  ]);
  expect(answer).toMatchObject({ code: 1, error: expect.stringMatching(/changed/) });
  expect(CliTelemetry).not.toHaveBeenCalled();
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(path.join(path.dirname(second), 'dashboard-uploads.off'))).toBe(false);
});
