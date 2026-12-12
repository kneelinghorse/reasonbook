// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Uses disposable Git indexes to verify a migration wait preserves every staged tuple.
// ABOUTME: Exercises ambiguous spellings, unsafe retry targets and interrupted index preparation.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import childProcess from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { recordMoveInIndex } from '../../src/cli/migrate-index';
import { recordIgnoreEdit } from '../../src/cli/migrate-ignore';
import { LEGACY } from '../../src/intelligence/legacy-compat';

const OLD = LEGACY.recordDirectory;
const STORE = LEGACY.databaseFile;
let root: string;
let top: string;
let env: NodeJS.ProcessEnv;

function gitAt(cwd: string, args: string[], input?: string | Buffer): Buffer {
  const result = childProcess.spawnSync('git', args, { cwd, env, input });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

const git = (args: string[], input?: string | Buffer) => gitAt(top, args, input);
const blob = (text: string) => git(['hash-object', '-w', '--stdin'], text).toString('ascii').trim();
const stageListing = () => git(['ls-files', '--stage', '-z', '--full-name']);
const indexFile = () => path.join(top, '.git', 'index');
const stage = (name: string, sha: string, mode = '100644') =>
  git(['update-index', '--add', '--cacheinfo', `${mode},${sha},${name}`]);
const snapshot = () => ({
  index: createHash('sha256').update(fs.readFileSync(indexFile())).digest('hex'),
  entries: stageListing().toString('latin1'),
});

function project(prefix: string): string {
  const projectRoot = path.join(top, prefix);
  fs.mkdirSync(projectRoot, { recursive: true });
  return projectRoot;
}

function waitUnchanged(projectRoot: string, firstRun = false) {
  const before = snapshot();
  const result = recordMoveInIndex(projectRoot, env, OLD, firstRun);
  // Diffing just filenames would miss replacements, lost stages or changed entry flags.
  expect(snapshot()).toEqual(before);
  expect(result.done).toBe(false);
  expect(result.pending.join(' ')).toMatch(/\S/);
  return result;
}

beforeEach(() => {
  const scratch = process.env.RBOOK_MIGRATE_INDEX_TEST_TMP ?? os.tmpdir();
  root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'rbook-migrate-index-safety-')));
  env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
  top = path.join(root, 'git');
  fs.mkdirSync(top);
  git(['init', '-q']);
  git(['config', 'core.ignorecase', 'true']);
  git(['config', 'core.precomposeunicode', 'false']);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('ambiguous migration index paths', () => {
  it.each([
    ['ASCII case', 'app', 'App'],
    ['non-ASCII case', 'été', 'Été'],
    ['Unicode normalization', 'été', 'e\u0301te\u0301'],
  ])('waits on a %s alias in a project prefix', (_kind, onDisk, indexed) => {
    const projectRoot = project(onDisk);
    const source = `${indexed}/${OLD}/notes.md`;
    stage('.gitignore', blob(`${onDisk}/${OLD}/jobs/\n`));
    stage(source, blob('record notes\n'));
    expect(gitAt(projectRoot, ['rev-parse', '--show-prefix']).toString('utf8')).toBe(
      `${onDisk}/\n`
    );
    expect(waitUnchanged(projectRoot, true).pending.join(' ')).toContain(source);
  });

  it.each([true, false])(
    'does not stage any ancestors when an ancestor lookup is ambiguous (tracked record: %s)',
    (tracked) => {
      const projectRoot = project('app/child');
      stage('.gitignore', blob(`app/child/${OLD}/jobs/\n`));
      stage('App/.gitignore', blob(`child/${OLD}/plans/\n`));
      stage('app/child/.gitignore', blob(`${OLD}/notes/\n`));
      if (tracked) stage(`app/child/${OLD}/tasks.md`, blob('tasks\n'));
      expect(waitUnchanged(projectRoot, true).pending.join(' ')).toContain('App/.gitignore');
    }
  );

  it.each(['RBOOK/notes.md', 'rbook/NOTES.md'])(
    'waits on the alternate spelling %s even when its staged content matches',
    (alternate) => {
      const sha = blob('same bytes\n');
      stage(`${OLD}/notes.md`, sha);
      stage(alternate, sha);
      expect(waitUnchanged(top).pending.join(' ')).toContain(alternate);
    }
  );

  it('preserves significant whitespace in the project prefix and worktree path in one batch', () => {
    const spacedTop = path.join(root, ' repository ');
    fs.renameSync(top, spacedTop);
    top = spacedTop;
    const prefix = ' leading Space ';
    const projectRoot = project(prefix);
    const original = `${prefix}/${OLD}/notes.md`;
    const target = `${prefix}/rbook/notes.md`;
    const sha = blob('staged notes\n');
    stage(original, sha, '100755');
    const commands = jest.spyOn(childProcess, 'spawnSync');
    expect(recordMoveInIndex(projectRoot, env, OLD, true).done).toBe(true);
    expect(stageListing().toString('utf8')).toBe(`100755 ${sha} 0\t${target}\0`);
    expect(
      commands.mock.calls.filter(
        ([cmd, args, options]) =>
          cmd === 'git' && args?.includes('--index-info') && !options?.env?.GIT_INDEX_FILE
      )
    ).toHaveLength(1);
  });

  it('uses live filesystem identity to distinguish a sibling from an alias', () => {
    const projectRoot = project('app');
    const sibling = project('App');
    const projectStat = fs.statSync(projectRoot, { bigint: true });
    const siblingStat = fs.statSync(sibling, { bigint: true });
    const source = `app/${OLD}/notes.md`;
    const other = `App/${OLD}/notes.md`;
    const sha = blob('move this project\n');
    const otherSha = blob('leave this project alone\n');
    stage(source, sha);
    stage(other, otherSha);
    if (projectStat.dev === siblingStat.dev && projectStat.ino === siblingStat.ino) {
      expect(waitUnchanged(projectRoot, true).pending.join(' ')).toContain(other);
      return;
    }
    expect(recordMoveInIndex(projectRoot, env, OLD, true).done).toBe(true);
    expect(stageListing().toString('utf8').split('\0').filter(Boolean)).toEqual([
      `100644 ${otherSha} 0\t${other}`,
      `100644 ${sha} 0\tapp/rbook/notes.md`,
    ]);
  });

  it('waits when an affected pathname cannot round-trip through UTF-8', () => {
    stage('.gitignore', blob(`${OLD}/jobs/\n`));
    const invalid = Buffer.concat([
      Buffer.from(`100644 ${blob('keep raw name\n')} 0\t${OLD}/`),
      Buffer.from([0xff]),
      Buffer.from('.md\0'),
    ]);
    git(['update-index', '-z', '--index-info'], invalid);
    expect(stageListing().includes(0xff)).toBe(true);
    expect(waitUnchanged(top, true).pending.join(' ')).toMatch(/UTF-8|encoding|round.trip/i);
  });

  it('leaves unrelated invalid-UTF-8 bytes in place while recording the exact move', () => {
    const sha = blob('valid source\n');
    stage(`${OLD}/notes.md`, sha);
    const invalid = Buffer.concat([
      Buffer.from(`100644 ${blob('unrelated\n')} 0\tother/`),
      Buffer.from([0xff]),
      Buffer.from('.md\0'),
    ]);
    git(['update-index', '-z', '--index-info'], invalid);
    expect(recordMoveInIndex(top, env, OLD, true).done).toBe(true);
    expect(stageListing()).toEqual(
      Buffer.concat([invalid, Buffer.from(`100644 ${sha} 0\trbook/notes.md\0`)])
    );
  });
});

describe('migration index retries validate the exact staged target', () => {
  it.each(['blob', 'mode'])(
    'waits without removing the source when the target %s differs',
    (mismatch) => {
      const oldSha = blob('original source bytes\n');
      stage(`${OLD}/notes.md`, oldSha);
      stage(
        'rbook/notes.md',
        mismatch === 'blob' ? blob('owner staged bytes\n') : oldSha,
        mismatch === 'mode' ? '100755' : '100644'
      );
      expect(waitUnchanged(top).pending.join(' ')).toContain('rbook/notes.md');
    }
  );

  it.each([true, false])(
    'checks the intended transformed staged ignore blob (matches: %s)',
    (matches) => {
      const original = `db/${STORE}\nowner/\n`;
      const oldSha = blob(original);
      const targetSha = matches ? blob(recordIgnoreEdit(original, false)) : oldSha;
      stage(`${OLD}/.gitignore`, oldSha);
      stage('rbook/.gitignore', targetSha);
      if (matches) {
        expect(recordMoveInIndex(top, env).done).toBe(true);
        expect(stageListing().toString('ascii')).toBe(`100644 ${targetSha} 0\trbook/.gitignore\0`);
      } else expect(waitUnchanged(top).pending.join(' ')).toContain('rbook/.gitignore');
    }
  );

  it.each(['skip-worktree', 'assume-unchanged', 'intent-to-add', 'conflict'])(
    'waits on a %s target, including a matching stage where one exists',
    (flag) => {
      const sha = blob(flag === 'intent-to-add' ? '' : 'same bytes\n');
      const target = 'rbook/notes.md';
      stage(`${OLD}/notes.md`, sha);
      if (flag === 'intent-to-add') {
        fs.writeFileSync(path.join(project('rbook'), 'notes.md'), 'not staged\n');
        git(['add', '-N', '--', target]);
      } else if (flag === 'conflict') {
        git(
          ['update-index', '-z', '--index-info'],
          `100644 ${sha} 2\t${target}\0` + `100644 ${blob('theirs\n')} 3\t${target}\0`
        );
      } else {
        stage(target, sha);
        git(['update-index', `--${flag}`, '--', target]);
      }
      expect(waitUnchanged(top).pending.join(' ')).toContain(target);
    }
  );

  it.each(['rbook', 'rbook/db', 'rbook/db/rbook.sqlite/child', `rbook/db/${STORE}`])(
    'waits on target blocker %s',
    (blocker) => {
      stage(`${OLD}/db/${STORE}`, blob('source db bytes\n'));
      stage(blocker, blob('owner bytes\n'));
      const reason = waitUnchanged(top).pending.join(' ');
      expect(reason).toContain(blocker);
      if (blocker.endsWith('/child')) expect(reason).toMatch(/directory/i);
    }
  );

  it('waits when two source names would map to one target', () => {
    stage(`${OLD}/db/${STORE}`, blob('old database blob\n'));
    stage(`${OLD}/db/rbook.sqlite`, blob('another target blob\n'));
    expect(waitUnchanged(top).pending.join(' ')).toContain('rbook/db/rbook.sqlite');
  });

  it('reports only the absence of old tracked paths when no target provenance exists', () => {
    stage('rbook/unrelated.md', blob('never under the old record\n'));
    const before = snapshot();
    const result = recordMoveInIndex(top, env);
    expect(result.done).toBe(true);
    expect(snapshot()).toEqual(before);
    expect(result.left.join(' ')).toMatch(/no tracked (old paths|entries under)/i);
    expect(result.left.join(' ')).not.toMatch(/records the move|already recorded/i);
  });
});

describe('changing or interrupting the index plan', () => {
  it('leaves the index untouched when Git omits flag evidence for a known source tuple', () => {
    const source = `${OLD}/notes.md`;
    stage(source, blob('known source\n'));
    const spawn = childProcess.spawnSync;
    let omitted = false;
    jest.spyOn(childProcess, 'spawnSync').mockImplementation(((command, args, options) => {
      const result = spawn(command, args, options);
      if (
        command !== 'git' ||
        !args?.includes('ls-files') ||
        !args.includes('--stage') ||
        !args.includes('--debug')
      )
        return result;
      expect(result.status).toBe(0);
      expect(result.stdout.toString()).toContain(`\t${source}\0`);
      omitted = true;
      return { ...result, stdout: Buffer.alloc(0) };
    }) as typeof childProcess.spawnSync);
    const reason = waitUnchanged(top, true).pending.join(' ');
    expect(omitted).toBe(true);
    expect(reason).toContain('could not verify the staged flags');
    expect(reason).toContain(source);
  });

  it('keeps a pre-existing index lock and makes no staged changes', () => {
    stage(`${OLD}/notes.md`, blob('source\n'));
    stage('.gitignore', blob(`${OLD}/jobs/\n`));
    const lock = `${indexFile()}.lock`;
    fs.writeFileSync(lock, 'some other process has the lock');
    expect(waitUnchanged(top, true).pending.join(' ')).toContain(lock);
    expect(fs.readFileSync(lock, 'utf8')).toBe('some other process has the lock');
  });

  it('asks the operator to rerun the original command when the project path contains shell syntax', () => {
    const prefix = 'folder\n$literal';
    const projectRoot = project(prefix);
    stage(`${prefix}/${OLD}/notes.md`, blob('source\n'));
    fs.writeFileSync(`${indexFile()}.lock`, 'some other process has the lock');
    expect(waitUnchanged(projectRoot).left.join(' ')).toContain(
      'rerun the same reasonbook migrate --apply command'
    );
  });

  it('keeps every old path when Git is interrupted before applying the batch', () => {
    stage(`${OLD}/notes.md`, blob('source\n'));
    stage('.gitignore', blob(`${OLD}/jobs/\n`));
    const spawn = childProcess.spawnSync;
    const commands: Array<readonly string[]> = [];
    jest.spyOn(childProcess, 'spawnSync').mockImplementation(((command, args, options) => {
      if (command !== 'git' || !args?.includes('--index-info') || options?.env?.GIT_INDEX_FILE)
        return spawn(command, args, options);
      commands.push(args);
      return {
        pid: 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from('interrupted before apply'),
        status: null,
        signal: 'SIGTERM',
      };
    }) as typeof childProcess.spawnSync);
    expect(waitUnchanged(top, true).pending.join(' ')).toMatch(/update-index|interrupt|batch/i);
    expect(commands).toHaveLength(1);
  });

  it('waits when a real second Git command changes the index during preparation', () => {
    stage(`${OLD}/.gitignore`, blob(`db/${STORE}\n`));
    stage(`${OLD}/notes.md`, blob('source\n'));
    const foreign = blob('staged while migration planned\n');
    const spawn = childProcess.spawnSync;
    let writerState: ReturnType<typeof snapshot> | undefined;
    jest.spyOn(childProcess, 'spawnSync').mockImplementation(((command, args, options) => {
      const result = spawn(command, args, options);
      if (command === 'git' && args?.[0] === 'hash-object' && !writerState) {
        stage('rbook/notes.md', foreign);
        writerState = snapshot();
      }
      return result;
    }) as typeof childProcess.spawnSync);
    const result = recordMoveInIndex(top, env, OLD, true);
    expect(writerState).toBeDefined();
    expect(snapshot()).toEqual(writerState);
    expect(result.done).toBe(false);
    expect(result.pending.join(' ')).toMatch(/index.*chang|chang.*index/i);
  });
});

describe('persisted flags outside the sparse checkout', () => {
  const source = `${OLD}/notes.md`;
  const target = 'rbook/notes.md';
  const other = 'elsewhere/kept.md';
  const text = 'staged bytes\n';
  const sparseFlags = (file: string) =>
    git(['-c', 'core.sparseCheckout=false', 'ls-files', '-t', '--', file]).toString('utf8');

  function sparsify(parked: string, cone: boolean) {
    const sha = blob(text);
    stage(source, sha);
    stage(parked, sha);
    stage('selected/control.md', sha);
    git([
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'sparse fixture',
    ]);
    git(
      cone
        ? ['sparse-checkout', 'set', '--cone', '--sparse-index', 'selected']
        : ['sparse-checkout', 'set', '--no-cone', '/selected/']
    );
    git(['update-index', '--no-skip-worktree', '--', source]);
    const materialized = path.join(top, parked);
    fs.mkdirSync(path.dirname(materialized), { recursive: true });
    fs.writeFileSync(materialized, text);
    expect(sparseFlags(parked)).toBe(`S ${parked}\n`);
    expect(sparseFlags(source)).toBe(`H ${source}\n`);
  }

  it('will not remove the source when Git would hide a materialized target skip-worktree flag', () => {
    sparsify(target, false);
    expect(git(['ls-files', '-t', '--', target]).toString('utf8')).toBe(`H ${target}\n`);
    expect(waitUnchanged(top).pending.join(' ')).toContain('skip-worktree');
    expect(sparseFlags(target)).toBe(`S ${target}\n`);
  });

  it.each([false, true])(
    'preserves an unrelated skip-worktree entry (sparse index: %s)',
    (cone) => {
      sparsify(other, cone);
      const storedTuple = git([
        '-c',
        'core.sparseCheckout=false',
        'ls-files',
        '--stage',
        '--',
        other,
      ]);
      expect(recordMoveInIndex(top, env, OLD, true).done).toBe(true);
      expect(git(['-c', 'core.sparseCheckout=false', 'ls-files', '--stage', '--', other])).toEqual(
        storedTuple
      );
      expect(sparseFlags(other)).toBe(`S ${other}\n`);
      expect(sparseFlags(source)).toBe('');
      expect(sparseFlags(target)).toBe(`H ${target}\n`);
    }
  );
});
