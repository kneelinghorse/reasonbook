// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A disposable Git index proves that Git's protected-path skips cannot partially stage a move.
// ABOUTME: The live index is checked by raw bytes and every NUL-delimited stage tuple.
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import childProcess from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { gitContext } from '../../src/cli/migrate-git';
import { checkIndexBatch } from '../../src/cli/migrate-index-batch-check';
import { recordMoveInIndex } from '../../src/cli/migrate-index';
import { LEGACY } from '../../src/intelligence/legacy-compat';

const OLD = LEGACY.recordDirectory;
let scratch: string;
let repo: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, args: string[], input?: string): Buffer {
  const result = childProcess.spawnSync('git', args, { cwd, env, input });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function stage(cwd: string, entry: string, content: string): string {
  const sha = git(cwd, ['hash-object', '-w', '--stdin'], content).toString('ascii').trim();
  git(cwd, ['update-index', '--add', '--cacheinfo', `100644,${sha},${entry}`]);
  return sha;
}

const indexPath = (cwd: string) =>
  path.resolve(
    cwd,
    git(cwd, ['rev-parse', '--git-path', 'index']).toString('utf8').replace(/\n$/, '')
  );
const listing = (cwd: string) => git(cwd, ['ls-files', '--stage', '-z', '--full-name']);

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migrate-index-batch-')));
  repo = path.join(scratch, 'repo');
  env = {
    PATH: process.env.PATH,
    HOME: scratch,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true });
});

it.each([
  { kind: 'NTFS short alias', protectedComponent: 'git~1', stripWarning: false },
  { kind: 'HFS ignorable character', protectedComponent: '.git\u200c', stripWarning: false },
  { kind: 'missing Git warning', protectedComponent: 'git~1', stripWarning: true },
])('waits when Git skips a protected path ($kind)', ({ protectedComponent, stripWarning }) => {
  const protectedPath = `${OLD}/${protectedComponent}/entry`;
  for (const config of ['core.protectNTFS', 'core.protectHFS'])
    git(repo, ['config', config, 'false']);
  stage(repo, protectedPath, 'old bytes\n');
  stage(repo, `${OLD}/valid.md`, 'a separate valid path\n');
  stage(repo, '.gitignore', `${OLD}/private/\n`);
  for (const config of ['core.protectNTFS', 'core.protectHFS'])
    git(repo, ['config', config, 'true']);
  const oldIndex = fs.readFileSync(indexPath(repo));
  const oldTuples = listing(repo);
  expect(oldTuples.toString('utf8')).toContain(protectedPath);
  let diagnosticRemoved = false;
  if (stripWarning) {
    const spawn = childProcess.spawnSync;
    jest.spyOn(childProcess, 'spawnSync').mockImplementation(((command, args, options) => {
      const result = spawn(command, args, options);
      if (
        command === 'git' &&
        args?.includes('update-index') &&
        args.includes('--index-info') &&
        options?.env?.GIT_INDEX_FILE
      ) {
        expect(result.status).toBe(0);
        expect(result.stderr.toString()).toContain('Ignoring path');
        diagnosticRemoved = true;
        return { ...result, stderr: Buffer.alloc(0) };
      }
      return result;
    }) as typeof childProcess.spawnSync);
  }
  const result = recordMoveInIndex(repo, env, OLD, true);
  expect(listing(repo).toString('latin1')).toEqual(oldTuples.toString('latin1'));
  expect(fs.readFileSync(indexPath(repo))).toEqual(oldIndex);
  expect(result.done).toBe(false);
  expect(result.pending.join(' ')).toContain(protectedComponent);
  if (stripWarning) expect(diagnosticRemoved).toBe(true);
});

it('reads a linked worktree split index without changing it or its shared base', () => {
  git(repo, ['commit', '--allow-empty', '-qm', 'base']);
  const linked = path.join(scratch, 'linked');
  git(repo, ['worktree', 'add', '-q', '--detach', linked, 'HEAD']);
  const source = `${OLD}/notes\twith\na break.md`;
  const target = 'rbook/notes\twith\na break.md';
  const sha = stage(linked, source, 'linked index bytes\n');
  git(linked, ['update-index', '--split-index']);
  const shared = git(linked, ['rev-parse', '--shared-index-path'])
    .toString('utf8')
    .replace(/\n$/, '');
  expect(shared).toContain('sharedindex.');
  const sharedFile = path.resolve(linked, shared);
  const sharedNames = () =>
    fs
      .readdirSync(path.dirname(sharedFile))
      .filter((name) => name.startsWith('sharedindex.'))
      .sort();
  const before = {
    bytes: fs.readFileSync(indexPath(linked)),
    tuples: listing(linked),
    shared: fs.readFileSync(sharedFile),
    sharedNames: sharedNames(),
  };
  const context = gitContext(linked, env);
  expect(context).not.toBeNull();
  expect(
    checkIndexBatch(
      context!,
      indexPath(linked),
      Buffer.from(`100644 ${sha} 0\t${target}\0` + `0 ${'0'.repeat(sha.length)}\t${source}\0`)
    )
  ).toBeUndefined();
  expect(fs.readFileSync(indexPath(linked))).toEqual(before.bytes);
  expect(listing(linked)).toEqual(before.tuples);
  expect(fs.readFileSync(sharedFile)).toEqual(before.shared);
  expect(sharedNames()).toEqual(before.sharedNames);
});

it('catches a stage tuple Git silently evicts outside the explicitly named batch paths', () => {
  const child = 'rbook/db/rbook.sqlite/owner';
  const target = 'rbook/db/rbook.sqlite';
  const sha = stage(repo, child, 'preserve the existing stage\n');
  const before = { index: fs.readFileSync(indexPath(repo)), tuples: listing(repo) };
  const context = gitContext(repo, env);
  expect(context).not.toBeNull();
  expect(
    checkIndexBatch(context!, indexPath(repo), Buffer.from(`100644 ${sha} 0\t${target}\0`))
  ).toContain(child);
  expect(fs.readFileSync(indexPath(repo))).toEqual(before.index);
  expect(listing(repo)).toEqual(before.tuples);
});

it('keeps a dirty moved file visible when the repository enables core.ignoreStat', () => {
  const source = `${OLD}/notes.md`;
  const target = 'rbook/notes.md';
  const dirty = 'owner changed these notes without staging them';
  fs.mkdirSync(path.dirname(path.join(repo, source)));
  fs.writeFileSync(path.join(repo, source), 'indexed text\n');
  const sha = stage(repo, source, 'indexed text\n');
  git(repo, ['config', 'core.ignoreStat', 'true']);
  fs.writeFileSync(path.join(repo, source), `${dirty}\n`);
  expect(git(repo, ['ls-files', '-v', '-z', '--', source]).toString('utf8')).toBe(`H ${source}\0`);
  fs.renameSync(path.join(repo, OLD), path.join(repo, 'rbook'));

  expect(recordMoveInIndex(repo, env, OLD, true)).toMatchObject({ done: true, pending: [] });
  expect(listing(repo).toString('utf8')).toBe(`100644 ${sha} 0\t${target}\0`);
  expect(git(repo, ['config', '--get', 'core.ignoreStat']).toString('utf8').trim()).toBe('true');

  const details = git(repo, ['ls-files', '--stage', '--debug', '-z', '--', target]).toString(
    'latin1'
  );
  const flags = details.match(/\tflags: ([0-9a-f]+)\n/);
  const diff = git(repo, ['diff', '--', target]).toString('utf8');
  expect(flags).not.toBeNull();
  expect({ assumeUnchanged: Number.parseInt(flags![1], 16) & 0x8000, diff }).toMatchObject({
    assumeUnchanged: 0,
    diff: expect.stringContaining(`+${dirty}`),
  });
});
