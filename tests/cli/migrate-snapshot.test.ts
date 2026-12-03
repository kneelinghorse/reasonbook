// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m05 — the snapshot of git's own answers and its comparison, with real git in scratch repositories:
// ABOUTME: what refuses and what does not, the answers kept as answers, git's version floor and the given-folder mode.
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import childProcess from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  GIT_FLOOR,
  SNAPSHOT_COMMANDS,
  takeSnapshot,
  type Snapshot,
} from '../../src/cli/migrate-snapshot';
import {
  compareSnapshots,
  coverer,
  REFUSAL_KINDS,
  REFUSING_SETTINGS,
  type Comparison,
} from '../../src/cli/migrate-snapshot-compare';

let tmp: string;
let home: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-snapshot-')));
  home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.config', 'git'), { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A scratch HOME and no system config, so only the repository's own config counts. */
const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, '.config'),
  GIT_CONFIG_NOSYSTEM: '1',
  ...extra,
});
function g(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  const run = childProcess.spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...env(extra),
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** A repository whose top level is the project root, holding a legacy record in `folder`. */
function project(
  spec: {
    folder?: string;
    recordIgnore?: string;
    rootIgnore?: string;
    files?: Record<string, string>;
    track?: string[];
  } = {}
): string {
  const top = path.join(tmp, 'repo');
  const folder = spec.folder ?? 'cmos';
  fs.mkdirSync(top, { recursive: true });
  g(top, ['init', '-q', '-b', 'main']);
  // As migrate leaves it before the rename: the store's old and new names both ignored.
  write(
    path.join(top, folder, '.gitignore'),
    spec.recordIgnore ?? 'db/cmos.sqlite\ndb/rbook.sqlite\n'
  );
  write(path.join(top, folder, 'db', 'cmos.sqlite'), 'store\n');
  write(path.join(top, folder, 'notes.md'), 'n\n');
  if (spec.rootIgnore !== undefined) write(path.join(top, '.gitignore'), spec.rootIgnore);
  for (const [rel, text] of Object.entries(spec.files ?? {})) write(path.join(top, rel), text);
  const tracked = [`${folder}/.gitignore`, `${folder}/notes.md`, ...(spec.track ?? [])];
  if (spec.rootIgnore !== undefined) tracked.push('.gitignore');
  g(top, ['add', '-f', '--', ...tracked]);
  g(top, ['commit', '-q', '-m', 'base']);
  return top;
}
/** Both of the move's renames, as s114-m06 takes the after-snapshot: the folder's, then the store's. */
function move(top: string, folder = 'cmos') {
  fs.renameSync(path.join(top, folder), path.join(top, 'rbook'));
  fs.renameSync(path.join(top, 'rbook/db/cmos.sqlite'), path.join(top, 'rbook/db/rbook.sqlite'));
}
const snap = (root: string, folder = 'cmos', extra: NodeJS.ProcessEnv = {}) =>
  takeSnapshot({ root, env: env(extra), folder });
const kinds = (comparison: Comparison) =>
  [...new Set(comparison.refusals.map((refusal) => refusal.kind))].sort();

/** A git on PATH ahead of the real one, answering some commands itself. */
function stubGit(lines: string): NodeJS.ProcessEnv {
  const real = childProcess
    .spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' })
    .stdout.trim();
  const dir = path.join(tmp, 'stub');
  write(path.join(dir, 'git'), `#!/bin/sh\n${lines}\nexec "${real}" "$@"\n`);
  fs.chmodSync(path.join(dir, 'git'), 0o755);
  return { PATH: `${dir}:${process.env.PATH}` };
}

describe("the comparison of git's answers around the move (s114-m05)", () => {
  it('refuses nothing for a clean move, with a commit in each worktree between the snapshots', () => {
    const top = project({
      rootIgnore: 'other/ignored/\n',
      files: { 'other/ignored/x.log': 'x\n', 'a.txt': 'a\n' },
      track: ['a.txt'],
    });
    const linked = path.join(tmp, 'linked');
    g(top, ['worktree', 'add', '-q', linked]);
    const before = snap(top);
    expect(before.failure).toBeUndefined();
    write(path.join(top, 'b.txt'), 'b\n');
    g(top, ['add', 'b.txt']);
    g(top, ['commit', '-q', '-m', 'between']);
    write(path.join(linked, 'c.txt'), 'c\n');
    g(linked, ['add', 'c.txt']);
    g(linked, ['commit', '-q', '-m', 'in the other worktree']);
    move(top);
    expect(compareSnapshots(before, snap(top), { folder: 'cmos' })).toEqual({
      refusals: [],
      notes: [],
    });
  });

  it('refuses a file the move would expose under a record folder spelled CMOS on disk', () => {
    const top = project({
      folder: 'CMOS',
      rootIgnore: 'CMOS/jobs/\n',
      files: { 'CMOS/jobs/new.pdf': 'cv\n' },
    });
    const before = snap(top, 'CMOS');
    move(top, 'CMOS');
    const after = snap(top, 'CMOS');
    expect(compareSnapshots(before, after, { folder: 'CMOS' }).refusals).toEqual([
      { kind: 'exposed', detail: 'rbook/jobs/new.pdf' },
    ]);
    // Keyed on another spelling than the disk's, the map would miss it (probe M).
    expect(compareSnapshots(before, after, { folder: 'cmos' }).refusals).toEqual([]);
  });

  it("refuses the store's rename exposing rbook/db/rbook.sqlite, which a folder-only map would pass", () => {
    const top = project({ recordIgnore: 'db/cmos.sqlite\n' });
    const before = snap(top);
    move(top);
    const after = snap(top);
    expect(compareSnapshots(before, after, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'exposed', detail: 'rbook/db/rbook.sqlite' },
    ]);
    expect(
      compareSnapshots(before, after, { folder: 'cmos', storeRenamed: false }).refusals
    ).toEqual([]);
  });

  it('refuses nothing for files created between the snapshots, visible or ignored', () => {
    const top = project({ rootIgnore: 'other/ignored/\n' });
    const before = snap(top);
    write(path.join(top, 'other/new.txt'), 'n\n');
    write(path.join(top, 'other/ignored/x.log'), 'x\n');
    move(top);
    expect(compareSnapshots(before, snap(top), { folder: 'cmos' }).refusals).toEqual([]);
  });

  it('refuses a worktree path the move took away, even on a git that prints no prunable line', () => {
    const top = project();
    g(top, ['worktree', 'add', '-q', path.join(top, 'cmos/wt')]);
    const before = snap(top);
    const inside = before.identity.worktrees.find((worktree) => worktree.path.endsWith('/cmos/wt'));
    expect(inside?.exists).toBe(true);
    move(top);
    const after = snap(top);
    expect(kinds(compareSnapshots(before, after, { folder: 'cmos' }))).toContain(
      'worktree missing'
    );
    // Before git 2.31 nothing marks the worktree prunable, so the list reads the same.
    const unmarked: Snapshot = {
      ...after,
      identity: {
        ...after.identity,
        worktrees: after.identity.worktrees.map((worktree) => ({ ...worktree, prunable: false })),
      },
    };
    expect(compareSnapshots(before, unmarked, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'worktree missing', detail: inside!.path },
    ]);
  });

  it('refuses on an input when the excludes file is set to cmos/../future.ignore, though it matches no file', () => {
    const top = project();
    g(top, ['config', 'core.excludesFile', 'cmos/../future.ignore']);
    write(path.join(top, 'future.ignore'), 'nothing-here/\n');
    const before = snap(top);
    expect(before.inputs.excludes).toMatch(/^[0-9a-f]{16}$/);
    move(top);
    // git opens the name as written, so with cmos/ gone it reads no file.
    expect(compareSnapshots(before, snap(top), { folder: 'cmos' }).refusals).toEqual([
      { kind: 'input', detail: `excludes ${before.inputs.excludes} -> ENOENT` },
    ]);
  });

  it('takes the same snapshot with GIT_CONFIG exported, naming an empty file, as without it', () => {
    const top = project();
    write(path.join(home, 'mine.ignore'), '*.tmp\n');
    g(top, ['config', 'core.excludesFile', path.join(home, 'mine.ignore')]);
    const empty = path.join(tmp, 'empty.config');
    fs.writeFileSync(empty, '');
    const plain = snap(top);
    expect(plain.config.some((entry) => entry.key === 'core.excludesfile')).toBe(true);
    expect(snap(top, 'cmos', { GIT_CONFIG: empty })).toEqual(plain);
  });

  it('keeps "not a git repository", "not a work tree" and bare as answers, not failures', () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    const bare = path.join(tmp, 'bare.git');
    g(tmp, ['init', '-q', '--bare', bare]);
    const top = project();
    const answers = [snap(plain), snap(bare), snap(path.join(top, '.git'))];
    expect(answers.map((answer) => [answer.identity.answer, answer.failure])).toEqual([
      ['not a git repository', undefined],
      ['bare', undefined],
      ['not a work tree', undefined],
    ]);
    for (const answer of answers)
      expect(compareSnapshots(answer, answer, { folder: 'cmos' })).toEqual({
        refusals: [],
        notes: [],
      });
  });

  it('reads git config --get exit 1 as unset, and any other exit as a failure', () => {
    const top = project();
    const unset = snap(
      top,
      'cmos',
      stubGit('case "$*" in *"--get core.ignorecase"*) exit 1;; esac')
    );
    expect(unset.failure).toBeUndefined();
    expect(unset.inputs.ignorecase).toBe('unset');
    const broken = snap(
      top,
      'cmos',
      stubGit('case "$*" in *"--get core.ignorecase"*) echo "fatal: bad config" >&2; exit 2;; esac')
    );
    expect(broken.failure).toMatch(
      /config --bool --get core.ignorecase failed in .*: fatal: bad config/
    );
  });

  it('fails the before-snapshot on a git older than the floor, naming the version it needs', () => {
    const top = project();
    const old = stubGit(
      'case "$1" in --version) echo "git version 2.17.0"; exit 0;; esac\n' +
        'case "$*" in *--no-renames*) echo "error: unknown option \\`no-renames\'" >&2; exit 129;; esac'
    );
    const before = snap(top, 'cmos', old);
    expect(before.failure).toContain('git 2.17.0 is older than 2.18.0');
    expect(kinds(compareSnapshots(before, snap(top), { folder: 'cmos' }))).toEqual(['git failed']);
    // The floor is the newest command the snapshot runs.
    const release = (version: string) => version.split('.').map(Number);
    const newest = [...SNAPSHOT_COMMANDS]
      .map((entry) => entry.since)
      .sort((a, b) => {
        const [x, y] = [release(a), release(b)];
        return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
      })
      .pop();
    expect(GIT_FLOOR).toBe(newest);
  });

  it('lists gitlinks and untracked folders holding a .git entry for the before-snapshot', () => {
    const top = project();
    const commit = g(top, ['rev-parse', 'HEAD']).trim();
    g(top, ['update-index', '--add', '--cacheinfo', `160000,${commit},lib`]);
    g(path.join(top), ['init', '-q', 'inner']);
    const before = takeSnapshot({ root: top, env: env(), folder: 'cmos', repositories: true });
    expect(before.gitlinks).toEqual(['lib']);
    expect(before.innerRepositories).toEqual(['inner/']);
  });
});

describe("the snapshot run from a given folder (s114-m05; the caller's environment in s114-m06)", () => {
  const comparable = (snapshot: Snapshot) => ({
    entries: snapshot.entries,
    tracked: snapshot.tracked,
    inputs: snapshot.inputs,
    config: snapshot.config,
  });

  it("from a subfolder, gives the top level's entries, tracked set, inputs and config origins", () => {
    // Plain ls-files from a subfolder lists that subfolder only, --git-path prints relative to the
    // folder git runs in, and config origins print relative to the top level (critic round 4).
    const top = project({
      rootIgnore: 'other/ignored/\n',
      files: { 'other/ignored/x.log': 'x\n', 'other/v.txt': 'v\n', 'sub/s.txt': 's\n' },
      track: ['sub/s.txt'],
    });
    const from = (cwd: string) =>
      takeSnapshot({ root: top, env: env(), folder: 'cmos', from: cwd });
    const fromTop = from(top);
    expect(fromTop.failure).toBeUndefined();
    expect(fromTop.tracked).toEqual(['cmos/.gitignore', 'cmos/notes.md']);
    expect(fromTop.config.find((entry) => entry.key === 'core.bare')?.origin).toBe(
      `file:${top}/.git/config`
    );
    expect(comparable(from(path.join(top, 'sub')))).toEqual(comparable(fromTop));
    expect(comparable(fromTop)).toEqual(comparable(snap(top)));
  });

  it('with GIT_DIR and GIT_WORK_TREE set, gives the same answers from the top, a subfolder and outside', () => {
    const top = project({
      rootIgnore: 'other/ignored/\n',
      files: { 'other/ignored/x.log': 'x\n', 'sub/s.txt': 's\n' },
      track: ['sub/s.txt'],
    });
    const store = path.join(tmp, 'store.git');
    fs.renameSync(path.join(top, '.git'), store);
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const caller = env({ GIT_DIR: store, GIT_WORK_TREE: top });
    const from = (cwd: string) =>
      takeSnapshot({ root: top, env: caller, folder: 'cmos', from: cwd });
    const fromTop = from(top);
    expect(fromTop.failure).toBeUndefined();
    expect(fromTop.identity.prefix).toBe('');
    expect(fromTop.tracked).toEqual(['cmos/.gitignore', 'cmos/notes.md']);
    expect(fromTop.entries).toContainEqual(['!', 'other/ignored/']);
    for (const cwd of [path.join(top, 'sub'), elsewhere])
      expect(comparable(from(cwd))).toEqual(comparable(fromTop));
  });
});

describe("the comparison's other refusals (s114-m05)", () => {
  const base = (over: Partial<Snapshot> = {}): Snapshot => ({
    identity: {
      answer: 'work tree',
      gitDir: `${tmp}/.git`,
      commonDir: `${tmp}/.git`,
      top: tmp,
      prefix: '',
      worktrees: [{ path: tmp, bare: false, prunable: false, exists: true }],
    },
    inputs: { infoExclude: 'a1', excludes: 'none', ignorecase: 'true', precomposeUnicode: 'true' },
    inputFiles: { infoExclude: `${tmp}/.git/info/exclude`, excludes: '' },
    config: [{ origin: 'file:.git/config', key: 'core.bare', value: 'false' }],
    entries: [],
    tracked: [],
    gitlinks: [],
    innerRepositories: [],
    ...over,
  });

  it('names its refusals from a closed list of seven', () => {
    expect([...REFUSAL_KINDS]).toEqual([
      'identity',
      'worktree missing',
      'input',
      'setting',
      'git failed',
      'exposed',
      'hidden',
    ]);
  });

  it('refuses a change to one of the six settings and notes any other config change', () => {
    const before = base();
    const after = base({
      config: [
        ...before.config,
        { origin: 'file:x', key: 'core.ignorecase', value: 'false' },
        { origin: 'file:x', key: 'user.name', value: 'someone' },
      ],
    });
    expect(compareSnapshots(before, after, { folder: 'cmos' })).toEqual({
      refusals: [{ kind: 'setting', detail: 'core.ignorecase unset -> false' }],
      notes: ['after the move git newly reads user.name=someone'],
    });
  });

  it('refuses a changed identity and a changed input', () => {
    const before = base();
    const after = base({
      identity: { ...before.identity, commonDir: '/elsewhere' },
      inputs: { ...before.inputs, infoExclude: 'b2' },
    });
    expect(compareSnapshots(before, after, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'identity', detail: `commonDir ${tmp}/.git -> /elsewhere` },
      { kind: 'input', detail: 'infoExclude a1 -> b2' },
    ]);
  });

  it('refuses a file outside the record that becomes ignored while it still exists', () => {
    write(path.join(tmp, 'other/v.txt'), 'v\n');
    const before = base({
      entries: [
        ['?', 'other/v.txt'],
        ['?', 'other/gone.txt'],
      ],
    });
    const after = base({ entries: [['!', 'other/']] });
    expect(compareSnapshots(before, after, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'hidden', detail: 'other/v.txt' },
    ]);
  });

  it('says only that git failed when a snapshot holds part of its answers', () => {
    const before = base();
    const after = base({
      failure: 'git status failed',
      inputs: { ...before.inputs, excludes: 'x' },
    });
    expect(compareSnapshots(before, after, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'git failed', detail: 'after the move: git status failed' },
    ]);
  });

  it('covers a path by a set and its ancestors, so a folder entry covers what sits under it', () => {
    const covered = coverer(['a/b/', 'x.txt']);
    expect(['a/b/c/d.txt', 'a/b/', 'x.txt', 'a/bc', 'a/b', 'y.txt'].map(covered)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("the build critic's round 1 states (s114-m05)", () => {
  /**
   * A repository at `topName` whose project sits at `projectRel` under it (or at the top), where the
   * project's own .gitignore ignores the record's jobs/ folder, so the move exposes jobs/new.pdf.
   */
  function exposing(topName: string, projectRel = '') {
    const top = path.join(tmp, topName);
    const root = projectRel ? path.join(top, projectRel) : top;
    fs.mkdirSync(top, { recursive: true });
    g(top, ['init', '-q', '-b', 'main']);
    write(path.join(root, 'cmos/.gitignore'), 'db/cmos.sqlite\ndb/rbook.sqlite\n');
    write(path.join(root, 'cmos/db/cmos.sqlite'), 'store\n');
    write(path.join(root, 'cmos/jobs/new.pdf'), 'cv\n');
    write(path.join(root, '.gitignore'), 'cmos/jobs/\n');
    g(top, ['add', '-A']);
    g(top, ['commit', '-q', '-m', 'base']);
    return { top, root };
  }
  const exposed = (before: Snapshot, after: Snapshot) =>
    compareSnapshots(before, after, { folder: 'cmos' }).refusals.map((refusal) => [
      refusal.kind,
      refusal.detail.normalize('NFC'),
    ]);

  it('catches the exposure for a project below the top level in a folder named in NFD, in both modes', () => {
    const nfd = 'Projé';
    const { root } = exposing('repo', `sub dir/${nfd}`);
    const want = [['exposed', `sub dir/${nfd.normalize('NFC')}/rbook/jobs/new.pdf`]];
    const plainBefore = snap(root);
    const givenBefore = takeSnapshot({ root, env: env(), folder: 'cmos', from: root });
    expect([plainBefore.failure, givenBefore.failure]).toEqual([undefined, undefined]);
    expect(givenBefore.identity.prefix?.normalize('NFC')).toBe(`sub dir/${nfd.normalize('NFC')}/`);
    move(root);
    expect(exposed(plainBefore, snap(root))).toEqual(want);
    expect(
      exposed(givenBefore, takeSnapshot({ root, env: env(), folder: 'cmos', from: root }))
    ).toEqual(want);
  });

  it('catches the exposure under a top level whose path is not ASCII, in both modes', () => {
    const { root } = exposing('José/日本');
    const plainBefore = snap(root);
    const givenBefore = takeSnapshot({ root, env: env(), folder: 'cmos', from: root });
    expect([plainBefore.failure, givenBefore.failure]).toEqual([undefined, undefined]);
    expect(plainBefore.identity.top).toBe(root);
    move(root);
    expect(exposed(plainBefore, snap(root))).toEqual([['exposed', 'rbook/jobs/new.pdf']]);
    expect(
      exposed(givenBefore, takeSnapshot({ root, env: env(), folder: 'cmos', from: root }))
    ).toEqual([['exposed', 'rbook/jobs/new.pdf']]);
  });

  it('fails, never passes, when git cannot name the prefix or the top level of a work tree', () => {
    const { root } = exposing('repo', 'proj');
    const noPrefix = snap(
      root,
      'cmos',
      stubGit('case "$*" in *--show-prefix*) echo "fatal: broken" >&2; exit 128;; esac')
    );
    expect(noPrefix.failure).toMatch(/rev-parse --show-prefix failed .*: fatal: broken/);
    const noTop = snap(
      root,
      'cmos',
      stubGit('case "$*" in *--show-toplevel*) echo "fatal: broken" >&2; exit 128;; esac')
    );
    expect(noTop.failure).toMatch(/rev-parse --show-toplevel failed .*: fatal: broken/);
    expect(kinds(compareSnapshots(noPrefix, noTop, { folder: 'cmos' }))).toEqual(['git failed']);
  });

  it('lists no tree whose record is not under it, and reads a project named ..proj as under the top', () => {
    const { root } = exposing('repo', '..proj');
    const given = takeSnapshot({ root, env: env(), folder: 'cmos', from: root });
    expect(given.identity.prefix).toBe('..proj/');
    expect(given.tracked).toEqual(['..proj/cmos/.gitignore']);
    // GIT_DIR and GIT_WORK_TREE naming another folder (the critic's layout E): the record is not under it.
    const store = path.join(tmp, 'store.git');
    g(tmp, ['init', '-q', '--bare', store]);
    const elsewhere = path.join(tmp, 'elsewhere');
    write(path.join(elsewhere, 'unrelated.txt'), 'u\n');
    const other = takeSnapshot({
      root,
      env: env({ GIT_DIR: store, GIT_WORK_TREE: elsewhere }),
      folder: 'cmos',
      from: elsewhere,
    });
    expect([other.failure, other.identity.prefix, other.entries]).toEqual([undefined, null, []]);
  });

  it('refuses a dangling link outside the record that the move hides, and reads an empty excludes setting as no file', () => {
    const top = project();
    fs.mkdirSync(path.join(top, 'other'));
    fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(top, 'other/link'));
    const base: Snapshot = { ...snap(top), entries: [['?', 'other/link']] };
    const hiding: Snapshot = { ...base, entries: [['!', 'other/']] };
    expect(compareSnapshots(base, hiding, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'hidden', detail: 'other/link' },
    ]);
    write(path.join(home, '.config/git/ignore'), '*.zz\n');
    g(top, ['config', 'core.excludesFile', '']);
    const unset = snap(top);
    expect([unset.inputs.excludes, unset.inputFiles.excludes]).toEqual(['none', '']);
    g(top, ['config', '--unset', 'core.excludesFile']);
    expect(snap(top).inputFiles.excludes).toBe(path.join(home, '.config/git/ignore'));
  });

  it('says a folder that is gone is gone, not that git is missing', () => {
    const top = project();
    const gone = path.join(tmp, 'gone');
    fs.mkdirSync(gone);
    fs.rmdirSync(gone);
    const result = takeSnapshot({ root: top, env: env(), folder: 'cmos', from: gone });
    expect(result.failure).toBe(`git cannot run in ${gone}, which no longer exists`);
  });

  it('pins the six refusing settings, and refuses an identity whose answer alone changed', () => {
    expect([...REFUSING_SETTINGS]).toEqual([
      'core.excludesfile',
      'core.ignorecase',
      'core.precomposeunicode',
      'core.worktree',
      'core.bare',
      'extensions.worktreeconfig',
    ]);
    const before = snap(project());
    const after: Snapshot = {
      ...before,
      identity: { ...before.identity, answer: 'not a work tree' },
    };
    expect(compareSnapshots(before, after, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'identity', detail: 'answer work tree -> not a work tree' },
    ]);
  });
});

describe("the build critic's round 2 states (s114-m05)", () => {
  /** The critic's layout A: the project's git directory moved out, named by GIT_DIR and GIT_WORK_TREE. */
  function layoutA() {
    const top = project({
      rootIgnore: 'other/ignored/\n',
      files: { 'other/ignored/x.log': 'x\n' },
    });
    const store = path.join(tmp, 'store.git');
    fs.renameSync(path.join(top, '.git'), store);
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    return { top, store, elsewhere };
  }

  it("from outside a work tree, fails on a --show-toplevel exit 128 in any words but git's own for it", () => {
    const { top, store, elsewhere } = layoutA();
    const caller = { GIT_DIR: store, GIT_WORK_TREE: top };
    const honest = takeSnapshot({ root: top, env: env(caller), folder: 'cmos', from: elsewhere });
    expect([honest.failure, honest.identity.answer, honest.identity.top]).toEqual([
      undefined,
      'not a work tree',
      top,
    ]);
    const broken = takeSnapshot({
      root: top,
      env: env({
        ...caller,
        ...stubGit('case "$*" in *--show-toplevel*) echo "fatal: broken" >&2; exit 128;; esac'),
      }),
      folder: 'cmos',
      from: elsewhere,
    });
    expect(broken.failure).toMatch(/rev-parse --show-toplevel failed .*: fatal: broken/);
    // git's own 128 for no work tree is an answer: a bare repository named by GIT_DIR.
    const bare = path.join(tmp, 'bare.git');
    g(tmp, ['init', '-q', '--bare', bare]);
    const named = takeSnapshot({
      root: top,
      env: env({ GIT_DIR: bare }),
      folder: 'cmos',
      from: elsewhere,
    });
    expect([named.failure, named.identity.answer, named.identity.top]).toEqual([
      undefined,
      'bare',
      null,
    ]);
  });

  it('fails when git names a top level that is not on disk, rather than reading "not under it"', () => {
    const { top, store, elsewhere } = layoutA();
    const missing = path.join(tmp, 'missing');
    const result = takeSnapshot({
      root: top,
      env: env({ GIT_DIR: store, GIT_WORK_TREE: missing }),
      folder: 'cmos',
      from: elsewhere,
    });
    expect(result.failure).toMatch(
      new RegExp(`^migrate cannot find the project under git's top level ${missing}: ENOENT`)
    );
  });

  it('refuses a hidden file beside a folder that became a file, without throwing', () => {
    const top = project();
    write(path.join(top, 'other/x/file.txt'), 'f\n');
    write(path.join(top, 'other/keep.txt'), 'k\n');
    const before: Snapshot = {
      ...snap(top),
      entries: [
        ['?', 'other/x/file.txt'],
        ['?', 'other/keep.txt'],
      ],
    };
    fs.rmSync(path.join(top, 'other/x'), { recursive: true });
    fs.writeFileSync(path.join(top, 'other/x'), 'now a file\n');
    const after: Snapshot = { ...before, entries: [['!', 'other/']] };
    expect(compareSnapshots(before, after, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'hidden', detail: 'other/keep.txt' },
    ]);
  });

  it('refuses no file through a folder that became a link, which git lists as the link (s114-m06, next step 1012)', () => {
    const top = project();
    write(path.join(top, 'other/x/file.txt'), 'f\n');
    write(path.join(top, 'other/keep.txt'), 'k\n');
    write(path.join(top, 'elsewhere/file.txt'), 'e\n');
    const before: Snapshot = {
      ...snap(top),
      entries: [
        ['?', 'other/x/file.txt'],
        ['?', 'other/keep.txt'],
      ],
    };
    fs.rmSync(path.join(top, 'other/x'), { recursive: true });
    fs.symlinkSync(path.join(top, 'elsewhere'), path.join(top, 'other/x'));
    // other/x/file.txt still opens, through the link, but git lists only "other/x".
    expect(fs.existsSync(path.join(top, 'other/x/file.txt'))).toBe(true);
    const after: Snapshot = { ...before, entries: [['!', 'other/']] };
    expect(compareSnapshots(before, after, { folder: 'cmos' }).refusals).toEqual([
      { kind: 'hidden', detail: 'other/keep.txt' },
    ]);
  });

  it('catches an exposure git prints in NFD with core.precomposeUnicode off', () => {
    const top = path.join(tmp, 'repo');
    fs.mkdirSync(top);
    g(top, ['init', '-q', '-b', 'main']);
    g(top, ['config', 'core.precomposeUnicode', 'false']);
    const nfd = 'résumés';
    write(path.join(top, 'cmos/.gitignore'), 'db/cmos.sqlite\ndb/rbook.sqlite\n');
    write(path.join(top, 'cmos/db/cmos.sqlite'), 'store\n');
    write(path.join(top, `cmos/${nfd}/cv.pdf`), 'cv\n');
    write(path.join(top, '.gitignore'), 'cmos/r*/\n');
    g(top, ['add', '--', 'cmos/.gitignore', '.gitignore']);
    g(top, ['commit', '-q', '-m', 'base']);
    const before = snap(top);
    move(top);
    expect(
      compareSnapshots(before, snap(top), { folder: 'cmos' }).refusals.map((refusal) => [
        refusal.kind,
        refusal.detail.normalize('NFC'),
      ])
    ).toEqual([['exposed', `rbook/${nfd.normalize('NFC')}/cv.pdf`]]);
  });

  it("reads info/exclude by the name git opens, and git's messages in the C locale", () => {
    const top = project();
    const plainProject = snap(top);
    expect(plainProject.inputs.infoExclude).toMatch(/^[0-9a-f]{16}$/);
    expect(plainProject.inputFiles.infoExclude).toBe(`${top}/.git/info/exclude`);
    // A git that translates its messages unless LC_ALL=C: the snapshot still reads "not a git repository".
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    const translated = snap(
      plain,
      'cmos',
      stubGit(
        'if [ "$LC_ALL" != "C" ]; then case "$*" in *--is-inside-work-tree*) echo "fatal: kein Git-Repository" >&2; exit 128;; esac; fi'
      )
    );
    expect([translated.identity.answer, translated.failure]).toEqual([
      'not a git repository',
      undefined,
    ]);
  });

  it('marks a snapshot that failed before git said where it stands as unknown, not as an answer', () => {
    const failed = snap(
      project(),
      'cmos',
      stubGit('case "$*" in *"worktree list"*) echo "fatal: broken" >&2; exit 128;; esac')
    );
    expect(failed.failure).toMatch(/worktree list --porcelain failed/);
    expect(failed.identity.answer).toBe('unknown');
  });
});
