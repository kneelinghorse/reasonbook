// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Real Git checks for migration's byte-safe, alias-aware index inventory.
// ABOUTME: Proves index evidence for paths, flags and pre-move submodule refusals in scratch.
import { afterEach, beforeEach, expect, it } from '@jest/globals';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { git, gitContext, gitPath } from '../../src/cli/migrate-git';
import { planIgnores } from '../../src/cli/migrate-ignore';
import { recordMoveInIndex } from '../../src/cli/migrate-index';
import { configuredExcludes } from '../../src/cli/migrate-ignore-sources';
import {
  foldIndexPath,
  indexPathsMayAlias,
  inspectMoveIndex,
  readIndexFlags,
} from '../../src/cli/migrate-index-inventory';

let top: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-index-census-')));
  env = { HOME: top, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' };
  run(['init', '-q']);
  run(['config', 'core.precomposeunicode', 'false']);
});

afterEach(() => fs.rmSync(top, { force: true, recursive: true }));

function run(args: string[], input?: Buffer): string {
  return git(top, args, env, input);
}

function stage(mode: string, oid: string, name: string | Buffer, stageNumber = 0): void {
  run(
    ['update-index', '-z', '--index-info'],
    Buffer.concat([Buffer.from(`${mode} ${oid} ${stageNumber}\t`), Buffer.from(name), Buffer.of(0)])
  );
}

function gitlinkOid(): string {
  const emptyTree = run(['mktree'], Buffer.alloc(0)).trim();
  return git(
    top,
    [
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit-tree',
      emptyTree,
    ],
    env,
    Buffer.from('fixture\n')
  ).trim();
}

it('preserves caller-controlled spaces and newlines in Git path answers', () => {
  const repo = path.join(top, 'repo ');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q'], env);
  const prefix = ' project\n /';
  const project = path.join(repo, prefix);
  fs.mkdirSync(project);

  const context = gitContext(project, env)!;
  expect(context.top).toBe(repo);
  expect(context.prefix).toBe(prefix);
  expect(gitPath(context, 'index ')).toBe(path.join(repo, '.git', 'index '));
  const excludes = ' ignore\n ';
  git(repo, ['config', 'core.excludesFile', excludes], env);
  expect(configuredExcludes(context)).toBe(path.join(repo, excludes));
});

it('refuses a staged gitlink under a plausible source spelling before any rename', () => {
  const root = path.join(top, 'app');
  fs.mkdirSync(path.join(root, 'cmos'), { recursive: true });
  stage('160000', gitlinkOid(), 'App/cmos/vendor');
  expect(() => planIgnores(root, env)).toThrow(/may hold the submodule.*App\/cmos\/vendor/);
  expect(fs.existsSync(path.join(root, 'cmos'))).toBe(true);
});

it('reports only in-scope invalid bytes and keeps embedded newlines and tabs for exact paths', () => {
  const oid = run(['hash-object', '-w', '--stdin'], Buffer.from('fixture')).trim();
  const source = 'app/cmos/note\nfile\tname';
  const target = 'app/rbook/db/rbook.sqlite';
  stage('100644', oid, source);
  stage('100644', oid, target);
  stage('100644', oid, '.gitignore');
  stage('100644', oid, 'app/.gitignore');
  stage('100644', oid, Buffer.concat([Buffer.from('app/cmos/invalid-'), Buffer.of(0xff)]));
  stage('100644', oid, Buffer.concat([Buffer.from('other/note-'), Buffer.of(0xff)]));
  fs.mkdirSync(path.join(top, 'app'));
  const context = gitContext(path.join(top, 'app'), env)!;

  const inspected = inspectMoveIndex(context, 'app/cmos', 'app/rbook');
  expect(inspected.source).toEqual([{ mode: '100644', sha: oid, stage: '0', path: source }]);
  expect(inspected.target).toEqual([{ mode: '100644', sha: oid, stage: '0', path: target }]);
  expect([...inspected.ancestors.keys()]).toEqual(['.gitignore', 'app/.gitignore']);
  expect(inspected.ambiguousSource).toEqual([expect.stringContaining('invalid UTF-8 bytes')]);
  expect(inspected.ambiguousSource[0]).toContain('app/cmos/invalid-');
  expect(inspected.ambiguousTarget).toEqual([]);
  expect(inspected.ambiguousAncestors).toEqual([]);
});

it('screens canonical and conservative case spellings, while preserving independently live paths', () => {
  const root = path.join(top, 'été');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(top, 'unrelated'));
  const context = gitContext(root, env)!;
  const oid = run(['hash-object', '-w', '--stdin'], Buffer.from('fixture')).trim();
  stage('100644', oid, 'Été/cmos/alias-source');
  stage('100644', oid, 'e\u0301te\u0301/rbook/alias-target');
  stage('100644', oid, 'Été/.GITIGNORE');
  stage('100644', oid, 'unrelated/cmos/notes');
  const inspected = inspectMoveIndex(context, 'été/cmos', 'été/rbook');
  expect(inspected.source).toEqual([]);
  expect(inspected.target).toEqual([]);
  expect(inspected.ambiguousSource).toEqual([expect.stringContaining('alias-source')]);
  expect(inspected.ambiguousTarget).toEqual([expect.stringContaining('alias-target')]);
  expect(inspected.ambiguousAncestors).toEqual([expect.stringContaining('.GITIGNORE')]);
  expect(foldIndexPath('Straße/é')).toBe(foldIndexPath('STRASSE/e\u0301'));
  expect(indexPathsMayAlias(context, 'été/cmos', 'unrelated/cmos')).toBe(false);
});

it('reads actual assume-unchanged, intent-to-add and skip-worktree bits under exact paths', () => {
  const report = 'cmos/note\nfile\tname';
  const intent = 'cmos/will add';
  const clean = 'cmos/clean';
  fs.mkdirSync(path.join(top, 'cmos'));
  fs.writeFileSync(path.join(top, report), 'contents');
  fs.writeFileSync(path.join(top, intent), 'pending');
  fs.writeFileSync(path.join(top, clean), 'untouched');
  run(['add', '--', report, clean]);
  run(['add', '-N', '--', intent]);
  run(['update-index', '--assume-unchanged', '--', report]);
  run(['update-index', '--skip-worktree', '--', report]);

  const context = gitContext(top, { ...env, GIT_LITERAL_PATHSPECS: '1' })!;
  const flags = readIndexFlags(context, ['cmos']);
  expect(flags.get(report)).toEqual(['assume-unchanged', 'skip-worktree']);
  expect(flags.get(intent)).toEqual(['intent-to-add']);
  expect(flags.get(clean)).toEqual([]);
});

it('returns all merged and unmerged exact stage tuples and target-ancestor files', () => {
  const oid = run(['hash-object', '-w', '--stdin'], Buffer.from('fixture')).trim();
  stage('100644', oid, 'app');
  const inventory = inspectMoveIndex(gitContext(top, env)!, 'app/cmos', 'app/rbook');
  expect(inventory.target).toEqual([{ mode: '100644', sha: oid, stage: '0', path: 'app' }]);
  stage('0', oid, 'app');
  for (const i of [1, 2, 3]) stage('100644', oid, 'app/rbook/conflicted', i);
  stage('100755', oid, 'app/rbook/runnable');
  const inspected = inspectMoveIndex(gitContext(top, env)!, 'app/cmos', 'app/rbook');
  expect(inspected.target.map(({ stage, mode }) => [stage, mode])).toEqual([
    ['1', '100644'],
    ['2', '100644'],
    ['3', '100644'],
    ['0', '100755'],
  ]);
});

it('refuses a possible source Gitlink whose indexed path has no UTF-8 spelling', () => {
  fs.mkdirSync(path.join(top, 'cmos'));
  stage('160000', gitlinkOid(), Buffer.concat([Buffer.from('cmos/bad-'), Buffer.of(0xff)]));
  expect(() => planIgnores(top, env)).toThrow(/may hold the submodule.*invalid UTF-8 bytes/);
  expect(fs.existsSync(path.join(top, 'cmos'))).toBe(true);
});

function shimOutput(pathname: string, tail: string) {
  const context = gitContext(top, env)!;
  fs.writeFileSync(
    path.join(top, 'git'),
    `#!/bin/sh\nprintf '100644 ${'1'.repeat(40)} 0\\t${pathname}\\000${tail}'\n`,
    { mode: 0o755 }
  );
  return { ...context, env: { ...context.env, PATH: top } };
}

it.each(['cmos//entry', 'cmos/./entry', 'cmos/../entry'])(
  'refuses the impossible Git pathname %s before looking it up',
  (rawPath) => {
    const broken = shimOutput(rawPath, '');
    expect(() => inspectMoveIndex(broken, 'cmos', 'rbook')).toThrow('invalid index path');
  }
);

it('refuses a debug response without the proven stat and flag grammar', () => {
  const broken = shimOutput('file', '  unknown flag format\\n');
  expect(() => readIndexFlags(broken, ['file'])).toThrow('unreadable index flags for "file"');
});

const rawIndex = () => ({
  hash: createHash('sha256')
    .update(fs.readFileSync(path.join(top, '.git', 'index')))
    .digest('hex'),
  stage: run(['ls-files', '--stage', '-z', '--full-name']),
});

it.each([true, false])(
  'does not remove an old entry beside a sharp-S alternate spelling (on disk: %s)',
  (present) => {
    const wanted = 'rbook/ß.md';
    const alternate = 'rbook/ẞ.md';
    if (present) {
      fs.mkdirSync(path.join(top, 'rbook'));
      fs.writeFileSync(path.join(top, wanted), 'working tree text');
      // APFS resolves both spellings to the same inode without a second directory entry.
      // A hardlink gives the same identity witness on a filesystem that does not fold the names.
      if (!fs.existsSync(path.join(top, alternate)))
        fs.linkSync(path.join(top, wanted), path.join(top, alternate));
      expect(fs.statSync(path.join(top, alternate), { bigint: true }).ino).toBe(
        fs.statSync(path.join(top, wanted), { bigint: true }).ino
      );
    }
    const oid = run(
      ['hash-object', '-w', '--stdin'],
      Buffer.from('expected staged version')
    ).trim();
    const other = run(['hash-object', '-w', '--stdin'], Buffer.from('other staged version')).trim();
    stage('100644', oid, 'cmos/ß.md');
    stage('100644', oid, wanted);
    stage('100644', other, alternate);
    const before = rawIndex();

    const result = recordMoveInIndex(top, env);
    expect(result.done).toBe(false);
    expect(result.pending.join(' ')).toContain(alternate);
    expect(rawIndex()).toEqual(before);
  }
);

it.each(['shortcut', 'nest/shortcut'])(
  'waits on confirmed live symlink %s with a different text key',
  (shortcut) => {
    const linkPath = `rbook/${shortcut}`;
    const linkDirectory = path.dirname(path.join(top, linkPath));
    const wanted = path.join(top, 'rbook', 'wanted.md');
    fs.mkdirSync(linkDirectory, { recursive: true });
    fs.writeFileSync(wanted, 'working tree text');
    const linkTarget = path.relative(linkDirectory, wanted);
    fs.symlinkSync(linkTarget, path.join(top, linkPath));
    const oid = run(
      ['hash-object', '-w', '--stdin'],
      Buffer.from('expected staged version')
    ).trim();
    const link = run(['hash-object', '-w', '--stdin'], Buffer.from(linkTarget)).trim();
    stage('100644', oid, 'cmos/wanted.md');
    stage('100644', oid, 'rbook/wanted.md');
    stage('120000', link, linkPath);
    const before = rawIndex();

    const result = recordMoveInIndex(top, env);
    expect(result.done).toBe(false);
    expect(result.pending.join(' ')).toContain(linkPath);
    expect(rawIndex()).toEqual(before);
  }
);

it('keeps a file with the same inode under a distinctly live sibling directory', () => {
  fs.mkdirSync(path.join(top, 'rbook', 'a'), { recursive: true });
  fs.mkdirSync(path.join(top, 'rbook', 'b'));
  fs.writeFileSync(path.join(top, 'rbook', 'a', 'notes'), 'working tree text');
  fs.linkSync(path.join(top, 'rbook', 'a', 'notes'), path.join(top, 'rbook', 'b', 'notes'));
  const oid = run(['hash-object', '-w', '--stdin'], Buffer.from('expected staged version')).trim();
  const sibling = run(
    ['hash-object', '-w', '--stdin'],
    Buffer.from('independent staged version')
  ).trim();
  stage('100644', oid, 'cmos/a/notes');
  stage('100644', sibling, 'rbook/b/notes');

  expect(recordMoveInIndex(top, env).done).toBe(true);
  const paths = Buffer.from(rawIndex().stage, 'latin1')
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  expect(paths).toEqual([`100644 ${oid} 0\trbook/a/notes`, `100644 ${sibling} 0\trbook/b/notes`]);
});

it('keeps the old indexed database beside a nonfold alias of the restored legacy file', () => {
  const old = 'cmos/db/cmos.sqlite';
  const canonical = 'rbook/db/rbook.sqlite';
  const legacy = 'rbook/db/cmos.sqlite';
  const alias = 'rbook/db/retired-store';
  fs.mkdirSync(path.dirname(path.join(top, canonical)), { recursive: true });
  fs.writeFileSync(path.join(top, canonical), 'current record');
  fs.writeFileSync(path.join(top, legacy), 'separate restored record');
  fs.symlinkSync('cmos.sqlite', path.join(top, alias));
  const inode = (name: string) => fs.statSync(path.join(top, name), { bigint: true }).ino;
  expect(inode(alias)).toBe(inode(legacy));
  expect(inode(alias)).not.toBe(inode(canonical));
  const oid = run(
    ['hash-object', '-w', '--stdin'],
    fs.readFileSync(path.join(top, canonical))
  ).trim();
  const link = run(['hash-object', '-w', '--stdin'], Buffer.from('cmos.sqlite')).trim();
  stage('100644', oid, old);
  stage('100644', oid, canonical);
  stage('120000', link, alias);
  const before = rawIndex();

  const result = recordMoveInIndex(top, env);
  expect({ done: result.done, index: rawIndex() }).toEqual({ done: false, index: before });
  expect(result.pending.join(' ')).toContain(alias);
});

it.each([
  ['other', 'app/cmos/vendor/lib', 'other'],
  ['bridges/record', 'app/cmos', 'bridges/record/vendor/lib'],
])(
  'detects a source Gitlink reached through %s with a different path depth',
  (link, destination, indexed) => {
    const root = path.join(top, 'app');
    const source = path.join(root, 'cmos');
    const submodule = path.join(source, 'vendor', 'lib');
    fs.mkdirSync(submodule, { recursive: true });
    const linkPath = path.join(top, link);
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(linkPath), path.join(top, destination)), linkPath);
    expect(fs.realpathSync.native(path.join(top, indexed))).toBe(submodule);
    stage('160000', gitlinkOid(), indexed);
    const before = rawIndex();
    const context = gitContext(root, env)!;

    const census = inspectMoveIndex(context, 'app/cmos', 'app/rbook');
    expect(census.source).toEqual([]);
    expect(census.sourceGitlink).toBe(JSON.stringify(indexed));
    expect(census.sourceGitlinkExact).toBe(false);
    expect(() => planIgnores(root, env)).toThrow(/may hold the submodule/);
    expect(fs.realpathSync.native(path.join(top, indexed))).toBe(submodule);
    expect(rawIndex()).toEqual(before);
  }
);

it('does not treat a Gitlink in a distinctly live neighboring record as a source alias', () => {
  const root = path.join(top, 'app');
  fs.mkdirSync(path.join(root, 'cmos'), { recursive: true });
  const sibling = path.join(root, 'cmos-archive', 'vendor', 'lib');
  fs.mkdirSync(sibling, { recursive: true });
  fs.symlinkSync('app/cmos-archive/vendor/lib', path.join(top, 'unrelated'));
  stage('160000', gitlinkOid(), 'unrelated');
  expect(
    inspectMoveIndex(gitContext(root, env)!, 'app/cmos', 'app/rbook').sourceGitlink
  ).toBeUndefined();
  expect(() => planIgnores(root, env)).not.toThrow();
});

it('prefers a later exact source Gitlink over an unresolved potential alias', () => {
  const root = path.join(top, 'app');
  const exact = 'app/cmos/vendor/lib';
  fs.mkdirSync(path.join(top, exact), { recursive: true });
  fs.symlinkSync('alias-loop', path.join(top, 'alias-loop'));
  const oid = gitlinkOid();
  stage('160000', oid, 'alias-loop');
  const context = gitContext(root, env)!;
  const uncertain = inspectMoveIndex(context, 'app/cmos', 'app/rbook');
  expect(uncertain.sourceGitlink).toBe('"alias-loop"');
  expect(uncertain.sourceGitlinkExact).toBe(false);

  stage('160000', oid, exact);
  const known = inspectMoveIndex(context, 'app/cmos', 'app/rbook');
  expect(known.sourceGitlink).toBe(JSON.stringify(exact));
  expect(known.sourceGitlinkExact).toBe(true);
});
