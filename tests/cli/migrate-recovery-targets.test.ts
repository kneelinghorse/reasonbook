// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Proves journal recovery preserves the record, refusal evidence, and both rename targets.
// ABOUTME: Exercises a real SQLite store and death while replacing the record's ignore file.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { LEGACY } from '../../src/intelligence/legacy-compat';
import { recoverMigration } from '../../src/cli/migrate-rollback';
import { cutoverSeams, JOURNAL, LOCK, PENDING, type Journal } from '../../src/cli/migrate-state';
import { migrationAccountHomePreload } from '../helpers/migration-account-home';
import {
  prepareUploadServerSources,
  uploadServerSourceLoader,
} from '../helpers/upload-server-source';

const REPO = path.resolve(__dirname, '../..');
const DEAD = 2147483647;
const WAIT = 120_000;
const originalIgnore = Buffer.from([0x23, 0x20, 0xe9, 0x0d, 0x0a]);
const editedIgnore = Buffer.concat([
  originalIgnore,
  Buffer.from('/db/rbook.sqlite*\n/db/snapshots/\n'),
]);
const backupRelative = path.join('db', 'snapshots', 'pre-migrate-fixture.sqlite');
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

let compiled: string;
let tmp: string;
let root: string;
let accountHome: string;
let source: string;
let destination: string;
let guard: string;
let journalFile: string;
let newDb: string;
let oldNameInDestination: string;
let recordDigest: string;
const seams = { ...cutoverSeams };

beforeAll(() => {
  compiled = prepareUploadServerSources(REPO, ['src/cli/migrate-rollback.ts']);
}, WAIT);
afterAll(() => fs.rmSync(compiled, { recursive: true, force: true }));
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-recovery-targets-')));
  root = path.join(tmp, 'project');
  accountHome = path.join(tmp, 'account');
  source = path.join(root, LEGACY.recordDirectory);
  destination = path.join(root, 'rbook');
  guard = path.join(root, LOCK);
  journalFile = path.join(root, JOURNAL);
  newDb = path.join(destination, 'db', 'rbook.sqlite');
  oldNameInDestination = path.join(destination, 'db', LEGACY.databaseFile);
  fs.mkdirSync(accountHome);
  const user = os.userInfo();
  jest.spyOn(os, 'userInfo').mockReturnValue({ ...user, homedir: accountHome });
  fs.mkdirSync(guard, { recursive: true });
  fs.mkdirSync(path.dirname(path.join(destination, backupRelative)), { recursive: true });
  const db = new Database(newDb);
  db.exec("CREATE TABLE witness (name TEXT); INSERT INTO witness VALUES ('record row');");
  db.close();
  recordDigest = sha(fs.readFileSync(newDb));
  fs.copyFileSync(newDb, path.join(destination, backupRelative));
  fs.writeFileSync(path.join(destination, '.gitignore'), editedIgnore, { mode: 0o444 });
});
afterEach(() => {
  Object.assign(cutoverSeams, seams);
  jest.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function journal(overrides: Partial<Journal> = {}): void {
  fs.writeFileSync(
    journalFile,
    JSON.stringify({
      pid: DEAD,
      source,
      destination,
      phase: 'database',
      backup: path.join(destination, backupRelative),
      originalIgnore: originalIgnore.toString('utf8'),
      originalIgnoreBytes: originalIgnore.toString('base64'),
      writtenIgnoreSha256: sha(editedIgnore),
      ignoreMode: 0o444,
      journalMode: 'delete',
      ...overrides,
    })
  );
}

function witness(dir: string, filename: string = LEGACY.databaseFile): void {
  const file = path.join(dir, 'db', filename);
  expect(sha(fs.readFileSync(file))).toBe(recordDigest);
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    expect(db.prepare('SELECT name FROM witness').get()).toEqual({ name: 'record row' });
  } finally {
    db.close();
  }
}

function assertGuarded(): void {
  expect(fs.lstatSync(guard).isDirectory()).toBe(true);
  expect(fs.lstatSync(journalFile).isFile()).toBe(true);
  expect(fs.existsSync(path.join(root, PENDING))).toBe(false);
}

describe('a retained migration journal does not authorize overwriting occupants', () => {
  it('rechecks the folder after undoing the database rename and resumes only after the obstruction is removed', () => {
    journal();
    let occupant: bigint | undefined;
    cutoverSeams.atCheck = (point) => {
      if (point !== 'store back') return;
      fs.mkdirSync(source);
      occupant = fs.statSync(source, { bigint: true }).ino;
    };
    expect(() => recoverMigration(root)).toThrow(source);
    expect(fs.statSync(source, { bigint: true }).ino).toBe(occupant);
    expect(fs.readdirSync(source)).toEqual([]);
    expect(fs.existsSync(newDb)).toBe(false);
    witness(destination);
    assertGuarded();

    cutoverSeams.atCheck = seams.atCheck;
    fs.rmdirSync(source);
    expect(recoverMigration(root)).toBe(true);
    witness(source);
    expect(fs.existsSync(guard)).toBe(false);
  });

  it.each(['folder', 'database'] as const)(
    'preserves a dangling %s target before either rename',
    (kind) => {
      journal();
      const target = kind === 'folder' ? source : oldNameInDestination;
      const unresolved = path.join(tmp, 'owner-can-restore-this');
      fs.symlinkSync(unresolved, target);
      const info: string[] = [];
      expect(() => recoverMigration(root, false, [], info)).toThrow(target);
      expect(fs.readlinkSync(target)).toBe(unresolved);
      witness(destination, 'rbook.sqlite');
      expect(info.join('\n')).toContain(path.join(destination, backupRelative));
      assertGuarded();

      fs.unlinkSync(target);
      expect(recoverMigration(root)).toBe(true);
      witness(source);
    }
  );

  it('preserves both database files without applying a rename or an ignore change', () => {
    journal();
    fs.writeFileSync(oldNameInDestination, 'an independent database owner');
    expect(() => recoverMigration(root)).toThrow(oldNameInDestination);
    expect(fs.readFileSync(oldNameInDestination, 'utf8')).toBe('an independent database owner');
    expect(fs.readFileSync(path.join(destination, '.gitignore'))).toEqual(editedIgnore);
    witness(destination, 'rbook.sqlite');
    assertGuarded();
  });

  it('rechecks the old database name after its initial preflight', () => {
    journal();
    const unresolved = path.join(tmp, 'created-after-preflight');
    const lstat = fs.lstatSync;
    let inserted = false;
    jest.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, opts?: object) => {
      const result = (lstat as (...args: unknown[]) => fs.Stats | undefined)(file, opts);
      if (!inserted && file === oldNameInDestination && !result) {
        inserted = true;
        fs.symlinkSync(unresolved, oldNameInDestination);
      }
      return result;
    }) as typeof fs.lstatSync);
    expect(() => recoverMigration(root)).toThrow(oldNameInDestination);
    expect(fs.readlinkSync(oldNameInDestination)).toBe(unresolved);
    witness(destination, 'rbook.sqlite');
    assertGuarded();
  });

  it('preserves an unexpected database directory and its contents', () => {
    journal();
    const elsewhere = path.join(tmp, 'different-db-directory');
    const db = path.dirname(newDb);
    fs.renameSync(db, elsewhere);
    fs.symlinkSync(elsewhere, db);
    expect(() => recoverMigration(root)).toThrow(db);
    expect(fs.readlinkSync(db)).toBe(elsewhere);
    expect(sha(fs.readFileSync(path.join(elsewhere, 'rbook.sqlite')))).toBe(recordDigest);
    assertGuarded();
  });

  it.each([process.pid, undefined])(
    'refuses a %s journal owner even beside a known guard owner',
    (pid) => {
      journal({ pid });
      fs.writeFileSync(path.join(guard, 'owner.json'), JSON.stringify({ pid: DEAD }));
      expect(() => recoverMigration(root)).toThrow('live or unknown owner');
      witness(destination, 'rbook.sqlite');
      assertGuarded();
    }
  );

  it('retains a dead journal when the adjacent guard names a live owner', () => {
    journal();
    const contents = JSON.stringify({ pid: process.pid });
    const owner = path.join(guard, 'owner.json');
    fs.writeFileSync(owner, contents);
    const recorded = fs.readFileSync(journalFile);
    expect(() => recoverMigration(root)).toThrow('live or unknown owner');
    expect(fs.readFileSync(journalFile)).toEqual(recorded);
    expect(fs.readFileSync(owner, 'utf8')).toBe(contents);
    witness(destination, 'rbook.sqlite');
    assertGuarded();
  });
});

describe('recovery keeps the recorded path and exact ignore bytes', () => {
  it('restores the recorded folder spelling through a project symlink and preserves its file mode', () => {
    const alias = path.join(tmp, 'project-alias');
    fs.symlinkSync(root, alias);
    journal({ folder: 'CMOS' });
    expect(recoverMigration(alias)).toBe(true);
    const restored = path.join(root, 'CMOS');
    expect(fs.readdirSync(root)).toEqual(['CMOS']);
    const ignore = path.join(restored, '.gitignore');
    expect(fs.readFileSync(ignore)).toEqual(originalIgnore);
    expect(fs.statSync(ignore).mode & 0o777).toBe(0o444);
    witness(restored);
  });

  it.each(['../CMOS', 'cmos\u212A', 'cmos\n', '', null])(
    'refuses the invalid spelling %j without an overwrite',
    (folder) => {
      journal({ folder: folder as string });
      expect(() => recoverMigration(root)).toThrow('Invalid recovery paths');
      witness(destination, 'rbook.sqlite');
      assertGuarded();
    }
  );

  it('retains the lowercase fallback when a moved legacy journal has no folder spelling', () => {
    journal({
      originalIgnore: null,
      originalIgnoreBytes: undefined,
      writtenIgnoreSha256: undefined,
    });
    const ignore = path.join(destination, '.gitignore');
    fs.unlinkSync(ignore);
    fs.writeFileSync(
      ignore,
      'db/*.sqlite\ndb/*.sqlite-wal\ndb/*.sqlite-shm\ndb/snapshots/pre-migrate-*.sqlite\ndb/snapshots/\n',
      { mode: 0o444 }
    );
    expect(recoverMigration(root)).toBe(true);
    expect(fs.readdirSync(root)).toEqual([LEGACY.recordDirectory]);
    expect(fs.existsSync(path.join(source, '.gitignore'))).toBe(false);
    witness(source);
  });

  it('preserves bytes an older journal cannot identify as its own edit', () => {
    const ignore = path.join(destination, '.gitignore');
    const ownerBytes = Buffer.concat([editedIgnore, Buffer.from('pinned-by-owner/\n')]);
    fs.unlinkSync(ignore);
    fs.writeFileSync(ignore, ownerBytes, { mode: 0o444 });
    journal({ writtenIgnoreSha256: undefined, folder: 'CMOS' });
    const kept: string[] = [];
    expect(recoverMigration(root, false, [], [], kept)).toBe(true);
    const restored = path.join(root, 'CMOS', '.gitignore');
    expect(fs.readFileSync(restored)).toEqual(ownerBytes);
    expect(kept.join('\n')).toContain(restored);
    expect(kept.join('\n')).not.toContain('lines migrate added');
    witness(path.dirname(restored));
  });

  it('retains the committed store, rebase of its backup through the recovery alias, and pending steps', () => {
    const alias = path.join(tmp, 'project-alias');
    fs.symlinkSync(root, alias);
    journal({ folder: 'CMOS', phase: 'committed', steps: ['documents'] });
    expect(recoverMigration(alias)).toBe(true);
    witness(destination, 'rbook.sqlite');
    expect(JSON.parse(fs.readFileSync(path.join(root, PENDING), 'utf8'))).toEqual({
      backup: path.join(alias, 'rbook', backupRelative),
      folder: 'CMOS',
      remaining: 'documents',
      steps: ['documents'],
    });
    expect(fs.existsSync(guard)).toBe(false);
  });

  it('preserves the existing pending bytes after a committed migration dies during guard release', () => {
    journal({ phase: 'committed' });
    const pending = path.join(root, PENDING);
    const bytes = JSON.stringify(
      {
        backup: path.join(destination, backupRelative),
        remaining: 'registration',
        steps: ['registration'],
      },
      null,
      4
    );
    fs.writeFileSync(pending, bytes);
    expect(recoverMigration(root)).toBe(true);
    expect(fs.readFileSync(pending, 'utf8')).toBe(bytes);
    witness(destination, 'rbook.sqlite');
    expect(fs.existsSync(guard)).toBe(false);
  });

  it('preserves a dangling pending path beside an already committed store', () => {
    journal({ phase: 'committed' });
    const pending = path.join(root, PENDING);
    const unresolved = path.join(tmp, 'intended-marker');
    fs.symlinkSync(unresolved, pending);
    expect(() => recoverMigration(root)).toThrow(pending);
    expect(fs.readlinkSync(pending)).toBe(unresolved);
    witness(destination, 'rbook.sqlite');
    assertGuarded();
  });

  it('preserves a user mode change even when the file still has the migrated bytes', () => {
    journal();
    fs.chmodSync(path.join(destination, '.gitignore'), 0o600);
    const kept: string[] = [];
    expect(recoverMigration(root, false, [], [], kept)).toBe(true);
    const ignore = path.join(source, '.gitignore');
    expect(fs.readFileSync(ignore)).toEqual(editedIgnore);
    expect(fs.statSync(ignore).mode & 0o777).toBe(0o600);
    expect(kept.join('\n')).toContain(ignore);
    witness(source);
  });

  it(
    'keeps a killed restore under its guard and names legacy residue without deleting another file',
    () => {
      journal({ folder: 'CMOS' });
      const restored = path.join(root, 'CMOS');
      const ignore = path.join(restored, '.gitignore');
      const originalRunTemp = path.join(destination, `.gitignore.rbook-${DEAD}.tmp`);
      fs.writeFileSync(originalRunTemp, 'original temporary bytes');
      const legacyRecoveryTemp = path.join(destination, '.gitignore.rbook-19803.tmp');
      fs.writeFileSync(legacyRecoveryTemp, 'might be from an older interrupted recovery');
      const child = spawnSync(
        process.execPath,
        [
          '-e',
          `${migrationAccountHomePreload(accountHome)}
${uploadServerSourceLoader(compiled)}
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === process.argv[2]) process.kill(process.pid, 'SIGKILL');
  rename(from, to);
};
require(${JSON.stringify(path.join(REPO, 'src/cli/migrate-rollback.ts'))}).recoverMigration(process.argv[1]);`,
          root,
          ignore,
        ],
        { encoding: 'utf8', timeout: WAIT }
      );
      expect({ signal: child.signal, stderr: child.stderr }).toEqual({
        signal: 'SIGKILL',
        stderr: '',
      });
      expect(fs.readFileSync(ignore)).toEqual(editedIgnore);
      const guardedTemp = path.join(guard, 'record-ignore.tmp');
      expect(fs.readFileSync(guardedTemp)).toEqual(originalIgnore);
      assertGuarded();

      const info: string[] = [];
      expect(recoverMigration(root, false, [], info)).toBe(true);
      expect(fs.existsSync(guard)).toBe(false);
      expect(fs.readFileSync(ignore)).toEqual(originalIgnore);
      expect(fs.statSync(ignore).mode & 0o777).toBe(0o444);
      const unproven = path.join(restored, path.basename(legacyRecoveryTemp));
      expect(fs.readFileSync(unproven, 'utf8')).toBe('might be from an older interrupted recovery');
      expect(info.join('\n')).toContain(unproven);
      witness(restored);
    },
    WAIT
  );
});
