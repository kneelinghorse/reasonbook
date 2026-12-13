// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Only verified marker absence at the original physical database can admit an upload.
// ABOUTME: Inventory the production multipart endpoints independently of the CLI and scheduler.

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { LEGACY } from '../../../src/intelligence/legacy-compat';
import {
  assertUploadSource,
  readUploadMarker,
  requireUploadSource,
  uploadPolicyRefusal,
  UploadPolicyError,
} from '../../../src/tools/rbook/dashboard-upload-policy';

const off = 'Reasonbook dashboard uploads off\n';
let temp: string;
let root: string;
let file: string;
let marker: string;
let lock: string;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-policy-'));
  root = path.join(temp, 'work');
  file = path.join(root, 'rbook/db/rbook.sqlite');
  marker = path.join(path.dirname(file), 'dashboard-uploads.off');
  lock = path.join(path.dirname(file), 'dashboard-uploads.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'original');
});
afterEach(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

function refused(code = 'UPLOAD_POLICY_UNAVAILABLE', folder = root) {
  expect(() => requireUploadSource(folder)).toThrow(
    expect.objectContaining({ code, suggestion: expect.any(String) })
  );
}

it('untyped callers cannot bypass admission by omitting the live source', () => {
  expect(() => assertUploadSource(undefined as never)).toThrow(UploadPolicyError);
});

it('only the setter reads the marker independently of the guard, advice sees the live veto', () => {
  expect(uploadPolicyRefusal(root)).toBeUndefined();
  fs.mkdirSync(lock);
  expect(readUploadMarker(marker)).toBeUndefined();
  fs.writeFileSync(marker, off);
  expect(readUploadMarker(marker)?.ino).toBe(fs.lstatSync(marker, { bigint: true }).ino);
  expect(uploadPolicyRefusal(root)?.code).toBe('UPLOAD_POLICY_UNAVAILABLE');
  fs.rmdirSync(lock);
  expect(uploadPolicyRefusal(root)?.code).toBe('PROJECT_UPLOAD_OFF');
  fs.writeFileSync(marker, off.trim());
  expect(() => readUploadMarker(marker)).toThrow(UploadPolicyError);
  expect(uploadPolicyRefusal(root)?.code).toBe('UPLOAD_POLICY_UNAVAILABLE');
});

it('the root alias, legacy layout and original path all respect the same marker', () => {
  const alias = path.join(temp, 'alias');
  fs.symlinkSync(root, alias);
  const source = requireUploadSource(alias);
  assertUploadSource(source, file);
  fs.writeFileSync(marker, off);
  refused('PROJECT_UPLOAD_OFF', alias);
  refused('PROJECT_UPLOAD_OFF');
  fs.renameSync(file, path.join(path.dirname(file), LEGACY.databaseFile));
  fs.renameSync(path.join(root, 'rbook'), path.join(root, LEGACY.recordDirectory));
  refused('PROJECT_UPLOAD_OFF', alias);
  fs.unlinkSync(path.join(root, LEGACY.recordDirectory, 'db', path.basename(marker)));
  expect(requireUploadSource(alias).dbPath).toContain(LEGACY.databaseFile);
  expect(() => assertUploadSource(source)).toThrow(UploadPolicyError);
});

it.each([
  'dangling marker',
  'linked marker',
  'directory',
  'fifo',
  'truncated',
  'padded',
  'wrong bytes',
  'unreadable',
  'guard',
  'dangling guard',
  'migration',
  'dangling migration',
  'hard-linked DB',
  'symlink DB',
  'no DB',
])('fails closed on %s', (mode) => {
  const link = path.join(temp, 'other');
  switch (mode) {
    case 'dangling marker':
      fs.symlinkSync(link, marker);
      break;
    case 'linked marker':
      fs.writeFileSync(marker, off);
      fs.linkSync(marker, link);
      break;
    case 'directory':
      fs.mkdirSync(marker);
      break;
    case 'fifo':
      execFileSync('mkfifo', [marker]);
      break;
    case 'truncated':
      fs.writeFileSync(marker, off.trim());
      break;
    case 'padded':
      fs.writeFileSync(marker, off + ' ');
      break;
    case 'wrong bytes':
      fs.writeFileSync(marker, '!' + off.slice(1));
      break;
    case 'unreadable':
      fs.writeFileSync(marker, off, { mode: 0 });
      break;
    case 'guard':
      fs.mkdirSync(lock);
      break;
    case 'dangling guard':
      fs.symlinkSync(link, lock);
      break;
    case 'migration':
      fs.mkdirSync(path.join(root, '.rbook-migration.lock'));
      break;
    case 'dangling migration':
      fs.symlinkSync(link, path.join(root, '.rbook-migration.json'));
      break;
    case 'hard-linked DB':
      fs.linkSync(file, link);
      break;
    case 'symlink DB':
      fs.renameSync(file, link);
      fs.symlinkSync(link, file);
      break;
    case 'no DB':
      fs.unlinkSync(file);
      break;
  }
  refused();
});

it('neither a stale alias nor an in-place restore can authorize already prepared bytes', () => {
  const alias = path.join(temp, 'other');
  fs.symlinkSync(root, alias);
  const source = requireUploadSource(alias);
  const next = path.join(temp, 'new');
  fs.cpSync(root, next, { recursive: true });
  fs.unlinkSync(alias);
  fs.symlinkSync(next, alias);
  expect(() => assertUploadSource(source)).toThrow(UploadPolicyError);
  const live = requireUploadSource(root);
  expect(() => assertUploadSource(live, path.join(next, 'rbook/db/rbook.sqlite'))).toThrow(
    UploadPolicyError
  );
  fs.renameSync(path.join(next, 'rbook/db/rbook.sqlite'), file);
  expect(() => assertUploadSource(live)).toThrow(UploadPolicyError);
  expect(() => requireUploadSource(root)).not.toThrow();
});

it('audits named whole-record calls and multipart sinks separately from the curated streams', () => {
  // Spelling census only. Computed methods, aliases and other body encodings need review.
  const repo = path.resolve(__dirname, '../../..');
  const files = execFileSync('git', ['ls-files', '-z', '--', 'src', 'scripts'], {
    cwd: repo,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const hits = files.flatMap((name) =>
    Array.from(
      fs
        .readFileSync(path.join(repo, name), 'utf8')
        .matchAll(
          /\.(registerProject|syncSqliteFile)\s*\(|new FormData\s*\(|body:\s*Readable\.toWeb\s*\(/g
        ),
      (m) => [name, m[1] ?? m[0].trim()]
    )
  );
  const client = 'src/tools/rbook/dashboard-client.ts';
  expect(hits).toEqual([
    ['scripts/register-fork.ts', 'registerProject'],
    ['src/tools/rbook/checkpoint-registration.ts', 'registerProject'],
    [client, 'body: Readable.toWeb('],
    [client, 'body: Readable.toWeb('],
    [client, 'new FormData('],
    [client, 'new FormData('],
    ['src/tools/rbook/dashboard-upload-attempt.ts', 'syncSqliteFile'],
  ]);
});

it('a linked inner record directory cannot bypass the physical owner’s migration guard', () => {
  const other = path.join(temp, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(path.join(root, 'rbook'), path.join(other, 'rbook'));
  fs.mkdirSync(path.join(root, '.rbook-migration.lock'));
  refused('UPLOAD_POLICY_UNAVAILABLE', other);
});
