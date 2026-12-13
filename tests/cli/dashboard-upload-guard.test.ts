// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The upload setter must refuse unfamiliar entries, guard its own inode and report durability faults.
// ABOUTME: Force failures at the physical file boundaries in temporary stores, never on a real setting.

import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { runCli } from '../../src/cli';
import { requireUploadSource } from '../../src/tools/rbook/dashboard-upload-policy';
import { seedRbookDb } from '../helpers/seedRbookDb';

let root: string;
let dbPath: string;
let marker: string;
let guard: string;
const bytes = 'Reasonbook dashboard uploads off\n';

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-guard-')));
  dbPath = seedRbookDb(root);
  marker = path.join(path.dirname(dbPath), 'dashboard-uploads.off');
  guard = path.join(path.dirname(dbPath), 'dashboard-uploads.lock');
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function apply(mode = 'off') {
  const output: string[] = [];
  const code = await runCli(
    ['config', 'dashboard-upload', mode, '--project-root', root, '--apply'],
    {
      env: { HOME: root, RBOOK_CONFIG_DIR: path.join(root, 'config') },
      cwd: root,
      readStdin: async () => '',
      stdout: (text) => output.push(text),
      stderr: (text) => output.push(text),
    }
  );
  return { code, text: output.join('') };
}

it.each(['directory', 'malformed', 'hardlink', 'dangling', 'symlink'])(
  'preserves a %s marker even on inherit',
  async (kind) => {
    const other = path.join(root, 'other');
    fs.writeFileSync(other, bytes);
    if (kind === 'directory') fs.mkdirSync(marker);
    if (kind === 'malformed') fs.writeFileSync(marker, bytes.replace('off', 'OFF'));
    if (kind === 'hardlink') fs.linkSync(other, marker);
    if (kind === 'dangling') fs.symlinkSync(path.join(root, 'absent'), marker);
    if (kind === 'symlink') fs.symlinkSync(other, marker);
    const before = fs.lstatSync(marker, { bigint: true });
    for (const mode of ['off', 'inherit']) {
      const result = await apply(mode);
      expect(result).toMatchObject({
        code: 1,
        text: expect.stringMatching(/preserve unexpected/i),
      });
      expect(fs.lstatSync(marker, { bigint: true }).ctimeNs).toBe(before.ctimeNs);
      expect(fs.readFileSync(other, 'utf8')).toBe(bytes);
      expect(fs.existsSync(guard)).toBe(false);
    }
  }
);

it.each(['dangling guard', 'file guard', 'hidden migration lock', 'hidden migration journal'])(
  'a %s cannot be mistaken for absence',
  async (kind) => {
    const blocked = kind.startsWith('hidden')
      ? path.join(root, kind.endsWith('lock') ? '.rbook-migration.lock' : '.rbook-migration.json')
      : guard;
    if (kind === 'file guard') fs.writeFileSync(blocked, 'unexpected');
    else fs.symlinkSync(path.join(root, 'absent'), blocked);
    const before = fs.lstatSync(blocked);
    const result = await apply();
    expect(result).toMatchObject({
      code: 1,
      text: expect.stringMatching(/owner.+stop.+uploaders/i),
    });
    expect(fs.lstatSync(blocked).ino).toBe(before.ino);
    expect(fs.existsSync(marker)).toBe(false);
  }
);

it('rejects an unreadable policy instead of treating access denied as a missing marker', async () => {
  fs.writeFileSync(marker, bytes);
  const open = fs.openSync;
  jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
    if (file === marker) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return open(file, ...args);
  });
  expect(await apply('inherit')).toMatchObject({
    code: 1,
    text: expect.stringContaining('EACCES'),
  });
  jest.restoreAllMocks();
  expect(fs.readFileSync(marker, 'utf8')).toBe(bytes);
});

function onSync(callback: (file: boolean) => void) {
  const sync = fs.fsyncSync;
  jest.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    callback(fs.fstatSync(fd).isFile());
    sync(fd);
  });
}

it('requires working directory sync before even creating a guard', async () => {
  const mkdir = jest.spyOn(fs, 'mkdirSync');
  onSync(() => {
    throw new Error('directory sync unsupported');
  });
  expect(await apply()).toMatchObject({
    code: 1,
    text: expect.stringContaining('directory sync unsupported'),
  });
  expect(mkdir).not.toHaveBeenCalled();
  expect(fs.existsSync(marker)).toBe(false);
});

it('syncs exclusive creation and both directory changes while maintaining exclusion through readback', async () => {
  const order: string[] = [];
  onSync((file) => {
    order.push(
      file
        ? 'file'
        : (fs.existsSync(guard) ? 'held' : 'free') + (fs.existsSync(marker) ? '-off' : '-inherit')
    );
  });
  expect(await apply()).toMatchObject({ code: 0 });
  expect(order).toEqual(['free-inherit', 'held-inherit', 'file', 'held-off', 'free-off']);
  order.length = 0;
  expect(await apply('inherit')).toMatchObject({ code: 0 });
  expect(order).toEqual(['free-off', 'held-off', 'held-inherit', 'free-inherit']);
});

it.each(['file', 'directory', 'readback', 'release', 'after release'])(
  'never reports a successful change on %s failure',
  async (stage) => {
    onSync((file) => {
      if (file && stage === 'readback') fs.writeFileSync(marker, 'interrupted');
      if (file && stage === 'file') throw new Error('file sync failed');
      if (file && stage === 'release') fs.writeFileSync(path.join(guard, 'unknown'), 'preserve');
      if (
        !file &&
        fs.existsSync(marker) &&
        (fs.existsSync(guard) ? stage === 'directory' : stage === 'after release')
      )
        throw new Error('directory sync failed');
    });
    const result = await apply();
    expect(result).toMatchObject({ code: 1, text: expect.stringMatching(/uncertain/i) });
    expect(result.text).toMatch(/offline/i);
    expect(result.text).not.toMatch(/Applied off/i);
    expect(fs.readFileSync(marker, 'utf8')).toBe(stage === 'readback' ? 'interrupted' : bytes);
    if (stage === 'release')
      expect(fs.readFileSync(path.join(guard, 'unknown'), 'utf8')).toBe('preserve');
    expect(() => requireUploadSource(root)).toThrow();
  }
);

it('keeps uploads blocked when removing the off marker cannot be synced', async () => {
  fs.writeFileSync(marker, bytes);
  onSync(() => {
    if (!fs.existsSync(marker)) throw new Error('sync failed');
  });
  expect(await apply('inherit')).toMatchObject({
    code: 1,
    text: expect.stringMatching(/uncertain/i),
  });
  expect(fs.existsSync(marker)).toBe(false);
  expect(() => requireUploadSource(root)).toThrow(/lock/);
});

it.each(['replacement guard', 'changed project id', 'migration', 'marker changed'])(
  'refuses a %s after exclusion, before removing protection',
  async (fault) => {
    fs.writeFileSync(marker, bytes);
    let fired = false;
    let replacement: number | undefined;
    onSync(() => {
      if (fired || !fs.existsSync(guard)) return;
      fired = true;
      if (fault === 'replacement guard') {
        fs.renameSync(guard, guard + '.old');
        fs.mkdirSync(guard);
        replacement = fs.lstatSync(guard).ino;
      } else if (fault === 'migration') fs.mkdirSync(path.join(root, '.rbook-migration.lock'));
      else if (fault === 'marker changed') fs.writeFileSync(marker, 'unknown');
      else {
        const db = new Database(dbPath);
        db.exec("UPDATE metadata SET value='new' WHERE key='project_id'");
        db.close();
      }
    });
    const result = await apply('inherit');
    expect(fired).toBe(true);
    expect(result).toMatchObject({ code: 1, text: expect.stringMatching(/uncertain/i) });
    if (replacement) expect(fs.lstatSync(guard).ino).toBe(replacement);
    expect(fs.readFileSync(marker, 'utf8')).toBe(fault === 'marker changed' ? 'unknown' : bytes);
  }
);

it('verifies identity again at completion and never removes a substituted guard', async () => {
  let replacement: number | undefined;
  onSync((file) => {
    if (file || !fs.existsSync(guard) || !fs.existsSync(marker)) return;
    fs.renameSync(guard, guard + '.old');
    fs.mkdirSync(guard);
    replacement = fs.lstatSync(guard).ino;
  });
  expect(await apply()).toMatchObject({ code: 1, text: expect.stringMatching(/uncertain/i) });
  expect(fs.lstatSync(guard).ino).toBe(replacement);
});

it('rejects a late store change even after the guard release is durable', async () => {
  onSync((file) => {
    if (file || fs.existsSync(guard) || !fs.existsSync(marker)) return;
    fs.copyFileSync(dbPath, dbPath + '.copy');
    fs.renameSync(dbPath + '.copy', dbPath);
  });
  expect(await apply()).toMatchObject({ code: 1, text: expect.stringMatching(/uncertain/i) });
  expect(fs.readFileSync(marker, 'utf8')).toBe(bytes);
});

it('an exclusive create refusal leaves the pre-existing entry untouched and releases the guard', async () => {
  const open = fs.openSync;
  jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
    if (file === marker && !fs.existsSync(marker)) {
      const fd = open(marker, 'wx');
      fs.writeFileSync(fd, 'unexpected');
      fs.closeSync(fd);
    }
    return open(file, ...args);
  });
  expect(await apply()).toMatchObject({ code: 1, text: expect.stringMatching(/EEXIST/) });
  expect(fs.readFileSync(marker, 'utf8')).toBe('unexpected');
  expect(fs.existsSync(guard)).toBe(false);
});
