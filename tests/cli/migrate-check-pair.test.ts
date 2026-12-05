// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m06: the check's pair in the caller's environment (five fixtures), what happens during the move (a commit,
// ABOUTME: an edit, the old folder back, a late opener, a CMOS record), the dry run under GIT_CONFIG, and the store's modes.
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import childProcess from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { migrateProject } from '../../src/cli/migrate';
import { acquireMigrationExclusion } from '../../src/cli/migrate-exclusion';
import { cutoverSeams, JOURNAL } from '../../src/cli/migrate-store';
import { assertNoRecordMigration, LEGACY } from '../../src/intelligence/legacy-compat';
import { fixtureKeepAlive } from '../helpers/fixture-keep-alive';
import { buildShape, git, shapeEnv, unlockShapes, type Shape } from '../helpers/migrate-shapes';

const OLD = LEGACY.recordDirectory;
const STORE = LEGACY.databaseFile;
const LOCK = '.rbook-migration.lock';

let tmp: string;
let held: childProcess.ChildProcess | undefined;
const seams = { ...cutoverSeams };
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migrate-pair-')));
});
afterEach(() => {
  Object.assign(cutoverSeams, seams);
  held?.kill('SIGKILL');
  held = undefined;
  unlockShapes(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const CASELESS = (() => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-case-'));
  try {
    fs.writeFileSync(path.join(probe, 'case'), '');
    return fs.existsSync(path.join(probe, 'CASE'));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();

const run = (shape: Pick<Shape, 'top' | 'env' | 'cwd'>, apply = true) =>
  migrateProject({
    projectRoot: shape.top,
    env: shape.env,
    apply,
    checkProcesses: false,
    cwd: shape.cwd,
  });
const succeeded = (result: { success: boolean; error?: unknown }) =>
  expect({ success: result.success, error: result.error }).toEqual({
    success: true,
    error: undefined,
  });
const visible = (top: string, env: NodeJS.ProcessEnv) =>
  git(top, ['ls-files', '-z', '-o', '--exclude-standard'], env).split('\0').filter(Boolean);
/** As the crashed owner would leave it: the journal and guard name a process that has ended. */
const ownerEnded = (top: string) => {
  for (const file of [path.join(top, JOURNAL), path.join(top, LOCK, 'owner.json')])
    if (fs.existsSync(file))
      fs.writeFileSync(
        file,
        JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), pid: 2147483647 })
      );
};
/** A separate process holding a file open until the test ends. */
function holdOpen(file: string): void {
  const ready = path.join(tmp, `ready-${Date.now()}`);
  held = childProcess.spawn(
    process.execPath,
    [
      '-e',
      `${fixtureKeepAlive(process.pid)}require('fs').openSync(process.argv[1], 'r');require('fs').writeFileSync(process.argv[2], '');`,
      file,
      ready,
    ],
    { stdio: 'ignore' }
  );
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 30_000;
  while (!fs.existsSync(ready)) {
    if (Date.now() > deadline) throw new Error('the opener never opened the file');
    Atomics.wait(sleeper, 0, 0, 20);
  }
}

/**
 * A repository whose git directory sits outside the work tree, named only by variables; the record is
 * untracked and info/exclude ignores it whole, so a move exposes its files to that git.
 */
function outsideGitDir(): { top: string; gitDir: string; env: NodeJS.ProcessEnv } {
  const shape = buildShape(tmp, 'control');
  const gitDir = path.join(shape.d, 'dot.git');
  git(shape.top, ['rm', '-r', '-q', '--cached', OLD], shape.env);
  git(shape.top, ['commit', '-qm', 'untrack the record'], shape.env);
  fs.renameSync(path.join(shape.top, '.git'), gitDir);
  fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), `${OLD}/\n`);
  return { top: shape.top, gitDir, env: shape.env };
}

describe("the pair in the caller's environment: the plan's five fixtures (s114-m06)", () => {
  it('absolute GIT_DIR and GIT_WORK_TREE, run from outside the work tree, refuses on an exposure under rbook/', async () => {
    const { top, gitDir, env } = outsideGitDir();
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const caller = { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: top };
    const result = await run({ top, env: caller, cwd: elsewhere });
    expect(result.success).toBe(false);
    // migrate's own lines keep the store ignored, so the exposed files are the record's others.
    expect(result.error?.message).toMatch(
      /exposed: rbook\/[^;]+ \(with GIT_DIR and GIT_WORK_TREE as set\)/
    );
    expect(fs.existsSync(path.join(top, OLD, 'db', STORE))).toBe(true);
    expect(fs.existsSync(path.join(top, 'rbook'))).toBe(false);
    expect(visible(top, caller)).not.toContainEqual(expect.stringMatching(/^(cmos|rbook)\//));
  });

  it('a relative GIT_DIR that resolves from a subfolder of the work tree is not refused when nothing changes', async () => {
    const shape = buildShape(tmp, 'control');
    fs.renameSync(path.join(shape.top, '.git'), path.join(shape.d, 'dot.git'));
    const sub = path.join(shape.top, 'other');
    const caller = { ...shape.env, GIT_DIR: '../../dot.git', GIT_WORK_TREE: '..' };
    expect(git(sub, ['rev-parse', '--show-toplevel'], caller).trim()).toBe(shape.top);
    const progress: string[] = [];
    const result = await migrateProject({
      projectRoot: shape.top,
      env: caller,
      apply: true,
      checkProcesses: false,
      cwd: sub,
      progress: (line) => progress.push(line),
    });
    succeeded(result);
    expect(progress[0]).toContain('with GIT_DIR and GIT_WORK_TREE as set');
    // Each line names whose view it reads, so two pairs' lines differ (critic B, round 1).
    expect(progress).toContainEqual(
      `reasonbook migrate: reading git's answers about ${shape.top}, with GIT_DIR and GIT_WORK_TREE as set, after the move`
    );
  });

  it('a relative GIT_DIR from a folder where it does not resolve is skipped and moves (the admitted case)', async () => {
    const { top, gitDir, env } = outsideGitDir();
    const deep = path.join(tmp, 'a', 'b');
    fs.mkdirSync(deep, { recursive: true });
    const caller = { ...env, GIT_DIR: path.relative(top, gitDir), GIT_WORK_TREE: top };
    const progress: string[] = [];
    const result = await migrateProject({
      projectRoot: top,
      env: caller,
      apply: true,
      checkProcesses: false,
      cwd: deep,
      progress: (line) => progress.push(line),
    });
    succeeded(result);
    // Skipped: its before-snapshot read "not a git repository", so no after-snapshot is taken.
    expect(progress).toEqual([
      `reasonbook migrate: reading git's answers from ${deep}, with GIT_DIR and GIT_WORK_TREE as set`,
    ]);
    // Pinned: git in the caller's environment, from the project root, now sees the record's files.
    expect(visible(top, { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: top })).toContain(
      'rbook/docs/a.md'
    );
  });

  it('GIT_DIR alone refuses from the project root, and moves from another folder (the admitted case)', async () => {
    const { top, gitDir, env } = outsideGitDir();
    const caller = { ...env, GIT_DIR: gitDir };
    const refused = await run({ top, env: caller, cwd: top });
    expect(refused.error?.message).toMatch(/exposed: rbook\/[^;]+ \(with GIT_DIR as set\)/);
    expect(fs.existsSync(path.join(top, OLD, 'db', STORE))).toBe(true);
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    // From another folder git takes that folder as the work tree, so the record is not under it.
    succeeded(await run({ top, env: caller, cwd: elsewhere }));
    expect(fs.existsSync(path.join(top, 'rbook', 'db', 'rbook.sqlite'))).toBe(true);
  });

  it('a bare repository named by GIT_DIR is not refused', async () => {
    const shape = buildShape(tmp, 'control');
    const bare = path.join(shape.d, 'bare.git');
    git(shape.d, ['init', '-q', '--bare', bare], shape.env);
    fs.rmSync(path.join(shape.top, '.git'), { recursive: true, force: true });
    succeeded(await run({ top: shape.top, env: { ...shape.env, GIT_DIR: bare }, cwd: shape.top }));
  });

  it("refuses before any write when the caller's folder is inside the record the move renames", async () => {
    const shape = buildShape(tmp, 'control');
    const inside = path.join(shape.top, OLD, 'docs');
    const result = await run({
      top: shape.top,
      env: { ...shape.env, GIT_DIR: path.join(shape.top, '.git') },
      cwd: inside,
    });
    expect(result.error?.message).toContain('inside the record folder the move renames');
    expect(fs.existsSync(path.join(shape.top, OLD, 'db', 'snapshots'))).toBe(false);
  });
});

describe("the caller's pair beside migrate's own, and when it cannot run (s114-m06, round 1, critic B finding 3)", () => {
  it("refuses when migrate's own git sees nothing change but the caller's, a second git folder over the same tree, does", async () => {
    const shape = buildShape(tmp, 'control');
    const other = path.join(shape.d, 'other');
    git(shape.d, ['init', '-q', other], shape.env);
    fs.writeFileSync(path.join(other, '.git', 'info', 'exclude'), `${OLD}/\n`);
    const caller = { ...shape.env, GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: shape.top };
    const result = await run({ top: shape.top, env: caller, cwd: shape.top });
    expect(result.error?.message).toMatch(
      /exposed: rbook\/[^;]+ \(with GIT_DIR and GIT_WORK_TREE as set\)/
    );
    expect(fs.existsSync(path.join(shape.top, OLD, 'db', STORE))).toBe(true);
  });

  it("refuses before any write when git fails in the caller's before-snapshot", async () => {
    const shape = buildShape(tmp, 'control');
    fs.rmSync(path.join(shape.top, '.git'), { recursive: true, force: true });
    const broken = path.join(shape.d, 'broken.git');
    git(shape.d, ['init', '-q', '--bare', broken], shape.env);
    fs.writeFileSync(path.join(broken, 'config'), '[core\n\tbroken\n');
    const result = await run({
      top: shape.top,
      env: { ...shape.env, GIT_DIR: broken },
      cwd: shape.top,
    });
    expect(result.error?.message).toContain(
      'git could not answer before the move, with GIT_DIR as set'
    );
    expect(fs.existsSync(path.join(shape.top, OLD, 'db', 'snapshots'))).toBe(false);
    expect(fs.existsSync(path.join(shape.top, LOCK))).toBe(false);
  });

  it("skips the caller's pair when git is not installed and no .git entry exists, and moves", async () => {
    const shape = buildShape(tmp, 'control');
    fs.rmSync(path.join(shape.top, '.git'), { recursive: true, force: true });
    const nowhere = path.join(shape.d, 'no-git-here');
    fs.mkdirSync(nowhere);
    const result = await run({
      top: shape.top,
      env: { ...shape.env, PATH: nowhere, GIT_DIR: path.join(shape.d, 'any.git') },
      cwd: shape.top,
    });
    succeeded(result);
    expect(fs.existsSync(path.join(shape.top, 'rbook', 'db', 'rbook.sqlite'))).toBe(true);
  });
});

describe('what happens during the move, after both renames (s114-m06)', () => {
  it('a commit made during the move changes nothing the check compares, and the move goes ahead', async () => {
    const shape = buildShape(tmp, 'otherWT');
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') {
        git(shape.top, ['commit', '-q', '--allow-empty', '-m', 'during'], shape.env);
        git(
          path.join(shape.d, 'wt2'),
          ['commit', '-q', '--allow-empty', '-m', 'during'],
          shape.env
        );
      }
    };
    succeeded(await run(shape));
  });

  it('an edit to a .gitignore during the move refuses, saying git changed under it and to retry', async () => {
    const shape = buildShape(tmp, 'control');
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') fs.writeFileSync(path.join(shape.top, '.gitignore'), '');
    };
    const result = await run(shape);
    expect(result.error?.message).toContain('exposed: other/b.tmp');
    expect(result.error?.message).toContain('something else changed the repository');
    expect(result.error?.message).toContain('retry once nothing else is changing it');
    cutoverSeams.atCheck = () => undefined;
    // The edit stands, so the retry moves.
    succeeded(await run(shape));
  });

  it('the old folder made again during the move keeps the record where it is, until it is moved aside and put back', async () => {
    const shape = buildShape(tmp, 'control');
    const stray = path.join(shape.top, OLD);
    cutoverSeams.atCheck = (point) => {
      if (point !== 'renamed') return;
      fs.writeFileSync(path.join(shape.top, '.gitignore'), '');
      fs.mkdirSync(path.join(stray, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(stray, 'docs', 'autosave.md'), 'late\n');
    };
    const refused = await run(shape);
    expect(refused.error?.message).toContain(
      `migrate could not rename the record back: ${stray} appeared during the move`
    );
    expect(refused.error?.message).toContain(`Move ${stray} aside`);
    expect(fs.existsSync(path.join(shape.top, 'rbook', 'db', 'rbook.sqlite'))).toBe(true);
    expect(fs.existsSync(path.join(shape.top, JOURNAL))).toBe(true);
    expect(fs.existsSync(path.join(shape.top, LOCK))).toBe(true);
    // The owner follows the refusal: the stray folder aside, the move again, the files back.
    cutoverSeams.atCheck = () => undefined;
    const aside = path.join(shape.d, 'stray-aside');
    fs.renameSync(stray, aside);
    ownerEnded(shape.top);
    succeeded(await run(shape));
    const record = path.join(shape.top, 'rbook');
    fs.copyFileSync(
      path.join(aside, 'docs', 'autosave.md'),
      path.join(record, 'docs', 'autosave.md')
    );
    expect(fs.readFileSync(path.join(record, 'docs', 'autosave.md'), 'utf8')).toBe('late\n');
    expect(fs.existsSync(path.join(shape.top, LOCK))).toBe(false);
  });

  it('a program that opens a record file during the move keeps no guard after the refusal', async () => {
    const shape = buildShape(tmp, 'F1');
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') holdOpen(path.join(shape.top, 'rbook', 'docs', 'a.md'));
    };
    const result = await run(shape);
    expect(result.error?.message).toContain('input: excludes');
    // The phase on disk says nothing was renamed, so rollback needs no open-file check.
    expect(fs.existsSync(path.join(shape.top, JOURNAL))).toBe(false);
    expect(fs.existsSync(path.join(shape.top, LOCK))).toBe(false);
    expect(() => assertNoRecordMigration(shape.top)).not.toThrow();
  });

  (CASELESS ? it : it.skip)(
    'a record spelled CMOS holding a file the move would expose refuses, end to end, by the comparison',
    async () => {
      const shape = buildShape(tmp, 'upper');
      const UPPER = OLD.toUpperCase();
      // The rule lives in the record, so the backstop before the rename still finds it; after the
      // rename it is gone, and only the comparison, mapping the CMOS spelling, sees the exposure.
      fs.writeFileSync(path.join(shape.top, UPPER, 'x.ignore'), 'jobs/\n');
      git(shape.top, ['config', 'core.excludesFile', `${shape.top}/${UPPER}/x.ignore`], shape.env);
      fs.writeFileSync(path.join(shape.top, UPPER, 'jobs', 'kept.doc'), 'k\n');
      const result = await run(shape);
      expect(result.error?.message).toContain('exposed: rbook/jobs/kept.doc');
      expect(result.error?.message).toContain('renaming CMOS/ to rbook/');
      expect(fs.existsSync(path.join(shape.top, UPPER, 'db', STORE))).toBe(true);
      expect(fs.readdirSync(shape.top)).toContain(UPPER);
    }
  );

  (CASELESS ? it : it.skip)(
    'a record spelled CMOS with a rule outside it naming CMOS/ refuses before the rename, by the backstop',
    async () => {
      const shape = buildShape(tmp, 'upper');
      const UPPER = OLD.toUpperCase();
      fs.writeFileSync(path.join(shape.top, '.git', 'info', 'exclude'), `${UPPER}/jobs/\n`);
      fs.writeFileSync(path.join(shape.top, UPPER, 'jobs', 'kept.doc'), 'k\n');
      const points: string[] = [];
      cutoverSeams.atCheck = (point) => void points.push(point);
      const result = await run(shape);
      expect(result.error?.message).toContain('visible to git: rbook/jobs/kept.doc');
      expect(points).not.toContain('renamed');
      expect(fs.readdirSync(shape.top)).toContain(UPPER);
    }
  );

  it("a change made inside the record during the move refuses with the retry wording, not the move's (critic A, round 1, finding 2)", async () => {
    const shape = buildShape(tmp, 'control');
    fs.appendFileSync(path.join(shape.top, OLD, '.gitignore'), 'docs/*.secret\n');
    git(shape.top, ['commit', '-qam', 'secret rule'], shape.env);
    fs.writeFileSync(path.join(shape.top, OLD, 'docs', 'key.secret'), 'k\n');
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed')
        fs.writeFileSync(path.join(shape.top, 'rbook', 'docs', '.gitignore'), '!key.secret\n');
    };
    const result = await run(shape);
    expect(result.error?.message).toContain('exposed: rbook/docs/key.secret');
    expect(result.error?.message).toContain('something else changed the repository');
    expect(result.error?.message).not.toContain('the move itself causes this');
  });

  it("keeps an edit made to the record's own .gitignore during the move, naming it, when the move refuses (critic A, round 1, finding 1)", async () => {
    const shape = buildShape(tmp, 'F1');
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed')
        fs.appendFileSync(path.join(shape.top, 'rbook', '.gitignore'), 'scratch/\n');
    };
    const result = await run(shape);
    expect(result.error?.message).toContain('input: excludes');
    const ignore = path.join(shape.top, OLD, '.gitignore');
    expect(result.error?.message).toContain(
      `${ignore} changed during the move, so migrate left it as it is`
    );
    expect(fs.readFileSync(ignore, 'utf8')).toContain('scratch/');
  });

  it('names an old folder that reappeared during a move the check accepts (critic A, round 1, finding 3)', async () => {
    const shape = buildShape(tmp, 'control');
    const stray = path.join(shape.top, OLD);
    cutoverSeams.atCheck = (point) => {
      if (point !== 'renamed') return;
      fs.mkdirSync(path.join(stray, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(stray, 'docs', 'autosave.md'), 'late\n');
    };
    const result = await run(shape);
    succeeded(result);
    expect(result.data?.left).toContainEqual(
      expect.stringContaining(`${stray} appeared during the move`)
    );
  });

  it("holds the store's lock while it asks git after the move and again with the record back (critic A, rounds 1 and 2)", async () => {
    const shape = buildShape(tmp, 'F1');
    const reads = (store: string) =>
      childProcess
        .spawnSync(
          process.execPath,
          [
            '-e',
            "const [file, sqlite] = process.argv.slice(1); try { const db = new (require(sqlite))(file, { readonly: true, timeout: 0 }); db.prepare('SELECT count(*) FROM sqlite_master').get(); db.close(); console.log('read'); } catch (error) { console.log('busy ' + error.code); }",
            store,
            require.resolve('better-sqlite3'),
          ],
          { encoding: 'utf8' }
        )
        .stdout.trim();
    const moved = path.join(shape.top, 'rbook', 'db', 'rbook.sqlite');
    const back = path.join(shape.top, OLD, 'db', STORE);
    const seen: string[] = [];
    // Probed from the progress lines, which run inside the after-snapshot and the third one.
    const result = await migrateProject({
      projectRoot: shape.top,
      env: shape.env,
      apply: true,
      checkProcesses: false,
      cwd: shape.top,
      progress: (line) => {
        if (line.endsWith(', after the move')) seen.push(`after: ${reads(moved)}`);
        if (line.endsWith(', again')) seen.push(`again: ${reads(back)}`);
      },
    });
    expect(result.error?.message).toContain('input: excludes');
    expect(seen).toEqual(['after: busy SQLITE_BUSY', 'again: busy SQLITE_BUSY']);
    expect(reads(back)).toBe('read');
  });

  it('a git that fails once after the move is not blamed on the move (critic B, round 1)', async () => {
    const shape = buildShape(tmp, 'control');
    const real = childProcess
      .execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' })
      .trim();
    const flag = path.join(shape.d, 'fail-once');
    const bin = path.join(shape.d, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh\nif [ -e "${flag}" ] && [ "$1" = "config" ]; then rm -f "${flag}"; echo "fatal: a passing failure" >&2; exit 128; fi\nexec '${real}' "$@"\n`,
      { mode: 0o755 }
    );
    const env = { ...shape.env, PATH: `${bin}:${process.env.PATH}` };
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') fs.writeFileSync(flag, '');
    };
    const result = await run({ top: shape.top, env, cwd: shape.top });
    expect(result.error?.message).toContain('git failed: after the move');
    // The third snapshot answered as before, yet git's failure, not the move, is the cause.
    expect(result.error?.message).not.toContain('the move itself causes this');
  });

  it('keeps the refusal when what reports progress throws during the third snapshot (critic A, round 1, finding 5)', async () => {
    const shape = buildShape(tmp, 'F1');
    const result = await migrateProject({
      projectRoot: shape.top,
      env: shape.env,
      apply: true,
      checkProcesses: false,
      cwd: shape.top,
      progress: (line) => {
        if (line.endsWith(', again')) throw new Error('stderr is closed');
      },
    });
    expect(result.error?.message).toContain('input: excludes');
    expect(result.error?.message).not.toContain('stderr is closed');
    expect(fs.existsSync(path.join(shape.top, LOCK))).toBe(false);
  });

  it('gives the stray-folder wording when the old folder appears between the two renames back (critic A, round 1, finding 6)', async () => {
    const shape = buildShape(tmp, 'F1');
    const stray = path.join(shape.top, OLD);
    cutoverSeams.atCheck = (point) => {
      if (point !== 'store back') return;
      fs.mkdirSync(path.join(stray, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(stray, 'docs', 'autosave.md'), 'late\n');
    };
    const result = await run(shape);
    expect(result.error?.message).toContain(
      `migrate could not rename the record back: ${stray} appeared during the move`
    );
    expect(fs.existsSync(path.join(shape.top, LOCK))).toBe(true);
  });

  it('a second migrate and a 4.x client opening the record during the move are both refused', async () => {
    const shape = buildShape(tmp, 'control');
    const seen: string[] = [];
    cutoverSeams.atCheck = (point) => {
      if (point !== 'renamed') return;
      expect(() => acquireMigrationExclusion(shape.top)).toThrow('Another migration owns');
      expect(() => assertNoRecordMigration(shape.top)).toThrow('migration is in progress');
      seen.push(point);
    };
    succeeded(await run(shape));
    expect(seen).toEqual(['renamed']);
  });
});

describe('the dry run under an exported GIT_CONFIG (s114-m06; a 4.15.0 dry run wrote into that file)', () => {
  it.each(['N5', 'W7'])('%s: the file GIT_CONFIG names keeps its bytes', async (name) => {
    const shape = buildShape(tmp, name);
    const file = shape.env.GIT_CONFIG as string;
    const bytes = fs.readFileSync(file);
    const dry = await run(shape, false);
    expect(dry.success).toBe(true);
    expect(fs.readFileSync(file)).toEqual(bytes);
    if (name === 'N5')
      expect(dry.data?.predicted).toEqual([expect.stringContaining(`${OLD}/git.config`)]);
  });
});

describe("the store's journal mode, the record's place, and no git at all (s114-m06, practice 4)", () => {
  const walStore = (top: string) => {
    const db = new Database(path.join(top, OLD, 'db', STORE));
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS probe_touch (x); INSERT INTO probe_touch VALUES (1);');
    db.close();
  };
  const modeOf = (file: string) => {
    const db = new Database(file, { readonly: true });
    try {
      return String(db.pragma('journal_mode', { simple: true }));
    } finally {
      db.close();
    }
  };

  it.each([
    ['WAL', 'control', 'moves', 'wal'],
    ['WAL', 'F1', 'refuses', 'wal'],
    ['DELETE', 'control', 'moves', 'delete'],
    ['DELETE', 'F1', 'refuses', 'delete'],
  ])('a %s store in shape %s %s and keeps its journal mode', async (mode, name, verdict, kept) => {
    const shape = buildShape(tmp, name);
    if (mode === 'WAL') walStore(shape.top);
    else {
      const db = new Database(path.join(shape.top, OLD, 'db', STORE));
      db.pragma('journal_mode = DELETE');
      db.close();
    }
    const result = await run(shape);
    expect(result.success).toBe(verdict === 'moves');
    const store =
      verdict === 'moves'
        ? path.join(shape.top, 'rbook', 'db', 'rbook.sqlite')
        : path.join(shape.top, OLD, 'db', STORE);
    expect(modeOf(store)).toBe(kept);
  });

  it('moves a project that is its own repository inside an outer one', async () => {
    const outer = path.join(tmp, 'outer');
    fs.mkdirSync(outer);
    const env = shapeEnv(tmp);
    git(outer, ['init', '-q'], env);
    fs.writeFileSync(path.join(outer, '.gitignore'), '*.log\n');
    const shape = buildShape(tmp, 'control');
    const inner = path.join(outer, 'proj');
    fs.renameSync(shape.top, inner);
    succeeded(await run({ top: inner, env: shape.env, cwd: inner }));
    expect(visible(inner, shape.env)).not.toContain('other/b.tmp');
  });

  it('takes no snapshot of a project with no .git anywhere above it and no location variable', async () => {
    const shape = buildShape(tmp, 'control');
    fs.rmSync(path.join(shape.top, '.git'), { recursive: true, force: true });
    const progress: string[] = [];
    const result = await migrateProject({
      projectRoot: shape.top,
      env: shape.env,
      apply: true,
      checkProcesses: false,
      cwd: shape.top,
      progress: (line) => progress.push(line),
    });
    succeeded(result);
    expect(progress).toEqual([]);
  });
});
