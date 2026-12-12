// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises aliases through real symlinks outside the index spelling of the project.
// ABOUTME: Index waits preserve every byte, including when a moved source link is now dangling.
import { afterEach, beforeEach, expect, it } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { recordMoveInIndex } from '../../src/cli/migrate-index';

let top: string;
let root: string;
let env: NodeJS.ProcessEnv;
const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: top, env, input });

function stage(file: string, contents: string, mode = '100644') {
  const oid = git(['hash-object', '-w', '--stdin'], contents).toString().trim();
  git(['update-index', '--add', '--cacheinfo', `${mode},${oid},${file}`]);
}

const snapshot = () => ({
  raw: fs.readFileSync(path.join(top, '.git/index')),
  tuples: git(['ls-files', '--stage', '-z']),
});

beforeEach(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-index-path-alias-')));
  env = { PATH: process.env.PATH, HOME: top, GIT_CONFIG_NOSYSTEM: '1' };
  git(['init', '-q']);
  root = path.join(top, 'app');
  fs.mkdirSync(path.join(root, 'rbook'), { recursive: true });
  fs.writeFileSync(path.join(root, 'rbook/notes.md'), 'notes\n');
  stage('app/cmos/notes.md', 'notes\n');
  fs.mkdirSync(path.join(top, 'bridges', 'level'), { recursive: true });
});

afterEach(() => fs.rmSync(top, { recursive: true, force: true }));

it.each([
  ['source that became dangling', '../../app/cmos', 'notes.md', 'source'],
  ['target', '../../app/rbook', 'notes.md', 'target'],
  ['ancestor ignore', '../../app', '.gitignore', 'ancestor ignore'],
])('waits on a differently rooted %s alias', (_label, destination, leaf, reason) => {
  fs.writeFileSync(path.join(root, '.gitignore'), 'cmos/private/\n');
  stage('app/.gitignore', 'cmos/private/\n');
  const alias = `bridges/level/link/${leaf}`;
  fs.symlinkSync(destination, path.join(top, 'bridges/level/link'), 'dir');
  stage(alias, 'competing staged bytes\n');
  const before = snapshot();
  const result = recordMoveInIndex(root, env, 'cmos', reason === 'target');
  expect(snapshot()).toEqual(before);
  expect(result.done).toBe(false);
  expect(result.pending.join(' ')).toContain(`indexed ${reason} path ${JSON.stringify(alias)}`);
});

it('keeps a separately tracked symlink to the moved note as its own index entry', () => {
  const alias = 'bridges/level/link';
  fs.symlinkSync('../../app/rbook/notes.md', path.join(top, alias));
  stage(alias, '../../app/rbook/notes.md', '120000');
  const symlinkTuple = snapshot()
    .tuples.toString()
    .split('\0')
    .find((row) => row.endsWith(alias));
  expect(recordMoveInIndex(root, env, 'cmos', true).done).toBe(true);
  const actual = snapshot().tuples.toString().split('\0');
  expect(actual).toContain(symlinkTuple);
  expect(actual.some((tuple) => tuple.endsWith('\tapp/rbook/notes.md'))).toBe(true);
  expect(actual.some((tuple) => tuple.endsWith('\tapp/cmos/notes.md'))).toBe(false);
});
