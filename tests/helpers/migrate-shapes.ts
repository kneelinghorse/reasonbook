// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Builds probe M's 31 repository shapes around a legacy record for migrate's check (s114-m06), each with
// ABOUTME: its environment, working folder and step during the move; ported from the planning probe's h.cjs and shapes2.cjs.
import childProcess from 'child_process';
import fs from 'fs';
import path from 'path';
import { LEGACY } from '../../src/intelligence/legacy-compat';
import { seedLegacyMigrationStore } from './legacyMigrationStore';

const OLD = LEGACY.recordDirectory;

export interface Shape {
  /** The shape's own folder, beside its repository. */
  readonly d: string;
  /** The project root, at the repository's top level. */
  readonly top: string;
  /** The environment migrate and the test's git run in. */
  readonly env: NodeJS.ProcessEnv;
  /** The caller's working folder. */
  readonly cwd: string;
  /** A step taken during the move, after both renames. */
  readonly during?: () => void;
}

interface Setup {
  readonly env?: NodeJS.ProcessEnv;
  readonly unset?: readonly string[];
  readonly cwd?: string;
  readonly during?: () => void;
}

/** A scratch home, config folder and XDG folder under tmp, with no system git config. */
export function shapeEnv(tmp: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: path.join(tmp, 'home'),
    RBOOK_CONFIG_DIR: path.join(tmp, 'home', '.config', 'rbook'),
    XDG_CONFIG_HOME: path.join(tmp, 'xdg'),
    GIT_CONFIG_GLOBAL: path.join(tmp, 'home', '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    RBOOK_CHECKPOINT_SYNC: 'off',
    RBOOK_SHARED_SYNC: 'off',
  };
}

export function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const run = childProcess.spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: { ...env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${run.stderr}`);
  return run.stdout;
}

const write = (file: string, text: string, mode?: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode === undefined ? undefined : { mode });
};

const REAL_GIT = childProcess
  .execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' })
  .trim();

type Build = (top: string, d: string, env: NodeJS.ProcessEnv) => Setup;

const tmpRule = (top: string, env: NodeJS.ProcessEnv) => {
  write(path.join(top, '.gitignore'), '*.tmp\n');
  git(top, ['add', '.gitignore'], env);
  git(top, ['commit', '-qm', 'i'], env);
};
const pdfRule = (top: string, env: NodeJS.ProcessEnv) => {
  write(path.join(top, '.gitignore'), `*.tmp\n${OLD}/jobs/*.pdf\n`);
  git(top, ['add', '.gitignore'], env);
  git(top, ['commit', '-qm', 'i'], env);
  write(path.join(top, OLD, 'jobs', 'new.pdf'), 'pdf\n');
};
const linkGitConfig = (top: string, text: string) => {
  write(path.join(top, OLD, 'repo.config'), text);
  fs.rmSync(path.join(top, '.git', 'config'));
  fs.symlinkSync(`../${OLD}/repo.config`, path.join(top, '.git', 'config'));
};
const n1: Build = (top, d) => {
  write(path.join(d, 'xdg', 'git', 'ignore'), '*.tmp\n');
  write(path.join(top, OLD, 'global.config'), `[core]\n\texcludesFile = ${d}/empty.ignore\n`);
  write(path.join(d, 'empty.ignore'), '');
  return {
    env: { XDG_CONFIG_HOME: path.join(d, 'xdg'), GIT_CONFIG_GLOBAL: 'rbook/global.config' },
    cwd: d,
  };
};
const n5: Build = (top, d, env) => {
  write(path.join(top, OLD, 'git.config'), `[core]\n\texcludesFile = ${d}/tmp.ignore\n`);
  write(path.join(d, 'tmp.ignore'), '*.tmp\n');
  git(top, ['config', 'include.path', `../${OLD}/git.config`], env);
  write(path.join(d, 'empty.config'), '');
  return { env: { GIT_CONFIG: path.join(d, 'empty.config') } };
};
const nestedRepo = (top: string, env: NodeJS.ProcessEnv) => {
  fs.mkdirSync(path.join(top, 'nest'));
  git(path.join(top, 'nest'), ['init', '-q'], env);
  write(path.join(top, 'nest', 'n.txt'), 'n\n');
};

/** Probe M's 20 shapes from sprint 112 and its 11 from sprint 114, by the plan's names. */
const SHAPES: Record<string, Build> = {
  control: (top, _d, env) => (tmpRule(top, env), {}),
  W1: (top, _d, env) => {
    tmpRule(top, env);
    git(
      top,
      ['config', 'includeIf.gitdir:/nonexistent/work/.path', '~rbooknosuchuser/.gitconfig-work'],
      env
    );
    return {};
  },
  W3: (top, _d, env) => {
    tmpRule(top, env);
    git(top, ['config', 'includeIf.gitdir:/nonexistent/work/.path', '~/.gitconfig-work'], env);
    return { unset: ['HOME'] };
  },
  W4: (top, d, env) => {
    tmpRule(top, env);
    fs.mkdirSync(path.join(d, 'home'));
    fs.symlinkSync(path.join(top, 'rbook', 'x.config'), path.join(d, 'home', '.gitconfig'));
    write(path.join(d, 'real.gitconfig'), '');
    return {
      env: { HOME: path.join(d, 'home'), GIT_CONFIG_GLOBAL: path.join(d, 'real.gitconfig') },
    };
  },
  W5: (top, _d, env) => {
    tmpRule(top, env);
    fs.symlinkSync('../rbook/wt.config', path.join(top, '.git', 'config.worktree'));
    return {};
  },
  W6: (top, d, env) => {
    tmpRule(top, env);
    fs.mkdirSync(path.join(d, 'home'));
    write(path.join(d, 'locked', 'g.config'), '');
    fs.symlinkSync(path.join(d, 'locked', 'g.config'), path.join(d, 'home', '.gitconfig'));
    fs.chmodSync(path.join(d, 'locked'), 0);
    return { env: { HOME: path.join(d, 'home') }, unset: ['GIT_CONFIG_GLOBAL'] };
  },
  W7: (top, d, env) => {
    tmpRule(top, env);
    write(path.join(d, 'legacy.config'), '[include]\n\tpath = ~/.gitconfig.local\n');
    return { env: { GIT_CONFIG: path.join(d, 'legacy.config') } };
  },
  lexical: (top, _d, env) => {
    tmpRule(top, env);
    git(top, ['config', 'core.excludesFile', `${top}/nope/../rbook/x.ignore`], env);
    return {};
  },
  C14: (top, _d, env) => {
    tmpRule(top, env);
    git(top, ['config', `includeIf.gitdir:${top}/.path`, '~/.gitconfig-work'], env);
    return {};
  },
  nested: (top, _d, env) => (tmpRule(top, env), nestedRepo(top, env), {}),
  N1: n1,
  N1top: (top, d, env) => ({ ...n1(top, d, env), cwd: top }),
  N5: n5,
  N5ctl: (top, d, env) => ({ ...n5(top, d, env), env: {} }),
  F1: (top, _d, env) => {
    write(path.join(top, OLD, 'future.ignore'), '*.later\n');
    git(top, ['config', 'core.excludesFile', `${top}/${OLD}/future.ignore`], env);
    return {};
  },
  H1: (top) => {
    write(path.join(top, OLD, 'ex.ignore'), 'v.txt\n');
    fs.rmSync(path.join(top, '.git', 'info', 'exclude'), { force: true });
    fs.symlinkSync('../../rbook/ex.ignore', path.join(top, '.git', 'info', 'exclude'));
    return {};
  },
  N2b: (top) => {
    fs.mkdirSync(path.join(top, 'elsewhere'));
    const config = fs.readFileSync(path.join(top, '.git', 'config'), 'utf8');
    linkGitConfig(top, `${config}[core]\n\tworktree = ${path.join(top, 'elsewhere')}\n`);
    return {};
  },
  bareLink: (top) => {
    linkGitConfig(top, '[core]\n\trepositoryformatversion = 0\n\tbare = true\n');
    return {};
  },
  gitfile: (top, _d, env) => {
    tmpRule(top, env);
    fs.renameSync(path.join(top, '.git'), path.join(top, OLD, 'repo.git'));
    write(path.join(top, '.git'), `gitdir: ${OLD}/repo.git\n`);
    git(top, ['config', 'core.worktree', top], env);
    return {};
  },
  LWin: (top, _d, env) => {
    tmpRule(top, env);
    git(top, ['worktree', 'add', '-q', `${OLD}/wt`], env);
    return {};
  },
  twin: (top, _d, env) => (pdfRule(top, env), {}),
  linkedWT: (top, d, env) => {
    tmpRule(top, env);
    const main = path.join(d, 'main');
    fs.renameSync(top, main);
    git(main, ['worktree', 'add', '-q', '-b', 'wt', top], env);
    fs.mkdirSync(path.join(top, OLD, 'db'), { recursive: true });
    fs.copyFileSync(
      path.join(main, OLD, 'db', LEGACY.databaseFile),
      path.join(top, OLD, 'db', LEGACY.databaseFile)
    );
    write(path.join(top, 'other', 'b.tmp'), 'b\n');
    write(path.join(top, 'other', 'v.txt'), 'v\n');
    return {};
  },
  otherWT: (top, d, env) => {
    tmpRule(top, env);
    git(top, ['worktree', 'add', '-q', '-b', 'wt2', path.join(d, 'wt2')], env);
    return {};
  },
  upper: (top, _d, env) => {
    pdfRule(top, env);
    fs.renameSync(path.join(top, OLD), path.join(top, `${OLD}_`));
    fs.renameSync(path.join(top, `${OLD}_`), path.join(top, OLD.toUpperCase()));
    return {};
  },
  subm: (top, d, env) => {
    tmpRule(top, env);
    const source = path.join(d, 'subsrc');
    fs.mkdirSync(source);
    git(source, ['init', '-q'], env);
    git(source, ['config', 'user.email', 'p@example.invalid'], env);
    git(source, ['config', 'user.name', 'p'], env);
    write(path.join(source, 's.txt'), 's\n');
    git(source, ['add', '-A'], env);
    git(source, ['commit', '-qm', 's'], env);
    git(top, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sub'], env);
    git(top, ['commit', '-qm', 'sub'], env);
    write(path.join(top, OLD, 'sub.ignore'), '*.secret\n');
    git(path.join(top, 'sub'), ['config', 'core.excludesFile', `${top}/${OLD}/sub.ignore`], env);
    write(path.join(top, 'sub', 'key.secret'), 'k\n');
    return {};
  },
  nestedSrc: (top, _d, env) => {
    tmpRule(top, env);
    nestedRepo(top, env);
    write(path.join(top, OLD, 'nest.ignore'), '*.secret\n');
    fs.rmSync(path.join(top, 'nest', '.git', 'info', 'exclude'), { force: true });
    fs.symlinkSync(
      path.join(top, OLD, 'nest.ignore'),
      path.join(top, 'nest', '.git', 'info', 'exclude')
    );
    write(path.join(top, 'nest', 'key.secret'), 'k\n');
    return {};
  },
  hooks: (top, _d, env) => {
    tmpRule(top, env);
    write(
      path.join(top, OLD, 'hooks', 'pre-commit'),
      '#!/bin/sh\nif git diff --cached --name-only | grep -q "\\.env$"; then echo "hook: refusing .env" >&2; exit 1; fi\n',
      0o755
    );
    git(top, ['add', `${OLD}/hooks`], env);
    git(top, ['commit', '-qm', 'hooks'], env);
    git(top, ['config', 'core.hooksPath', `${OLD}/hooks`], env);
    return {};
  },
  gitdirEnv: (top, d, env) => {
    tmpRule(top, env);
    write(path.join(top, OLD, 'x.ignore'), '*.txt\n');
    git(top, ['config', 'core.excludesFile', `${top}/${OLD}/x.ignore`], env);
    fs.renameSync(path.join(top, '.git'), path.join(d, 'dot.git'));
    return { env: { GIT_DIR: path.join(d, 'dot.git'), GIT_WORK_TREE: top } };
  },
  envcount: (top, _d, env) => {
    tmpRule(top, env);
    write(path.join(top, OLD, 'x.ignore'), '*.txt\n');
    return {
      env: {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.excludesFile',
        GIT_CONFIG_VALUE_0: `${top}/${OLD}/x.ignore`,
      },
    };
  },
  stubfail: (top, d, env) => {
    tmpRule(top, env);
    const flag = path.join(d, 'flag');
    write(
      path.join(d, 'bin', 'git'),
      `#!/bin/sh\nif [ -e "${flag}" ] && [ "$1" != "rev-parse" ] && [ "$1" != "worktree" ]; then echo "fatal: stub failure after the rename" >&2; exit 128; fi\nexec '${REAL_GIT}' "$@"\n`,
      0o755
    );
    return {
      env: { PATH: `${path.join(d, 'bin')}:${process.env.PATH}` },
      during: () => write(flag, ''),
    };
  },
  sparse: (top, _d, env) => {
    tmpRule(top, env);
    fs.appendFileSync(path.join(top, OLD, '.gitignore'), 'logs/\n');
    git(top, ['add', `${OLD}/.gitignore`], env);
    git(top, ['commit', '-qm', 'rule'], env);
    git(top, ['update-index', '--skip-worktree', `${OLD}/.gitignore`], env);
    fs.rmSync(path.join(top, OLD, '.gitignore'));
    write(path.join(top, OLD, 'logs', 'x.log'), 'x\n');
    return {};
  },
};

export const SHAPE_NAMES = Object.keys(SHAPES);

/**
 * A scratch repository holding a legacy record (a tracked .gitignore and docs/a.md, the store
 * ignored), a tracked README.md and other/keep.md, and untracked other/b.tmp and other/v.txt; then
 * the named shape's own setup.
 */
export function buildShape(tmp: string, name: string): Shape {
  const build = SHAPES[name];
  if (!build) throw new Error(`no shape named ${name}`);
  const d = path.join(tmp, 'shapes', name);
  const top = path.join(d, 'repo');
  fs.mkdirSync(top, { recursive: true });
  const base = shapeEnv(tmp);
  fs.mkdirSync(base.HOME as string, { recursive: true });
  git(top, ['init', '-q', '-b', 'main'], base);
  git(top, ['config', 'user.email', 'p@example.invalid'], base);
  git(top, ['config', 'user.name', 'p'], base);
  seedLegacyMigrationStore(top);
  write(
    path.join(top, OLD, '.gitignore'),
    `db/${LEGACY.databaseFile}\ndb/*.sqlite-wal\ndb/*.sqlite-shm\ndb/snapshots/\n`
  );
  write(path.join(top, OLD, 'docs', 'a.md'), 'a\n');
  write(path.join(top, 'README.md'), 'r\n');
  write(path.join(top, 'other', 'keep.md'), 'k\n');
  git(top, ['add', '-A'], base);
  git(top, ['commit', '-qm', 'base'], base);
  write(path.join(top, 'other', 'b.tmp'), 'b\n');
  write(path.join(top, 'other', 'v.txt'), 'v\n');
  const setup = build(top, d, base);
  const env: NodeJS.ProcessEnv = { ...base, ...(setup.env ?? {}) };
  for (const name of setup.unset ?? []) delete env[name];
  return { d, top, env, cwd: setup.cwd ?? top, during: setup.during };
}

/** Puts back the permissions a shape took away (W6's locked folder), so the folder can be deleted. */
export function unlockShapes(tmp: string): void {
  const shapes = path.join(tmp, 'shapes');
  if (!fs.existsSync(shapes)) return;
  for (const name of fs.readdirSync(shapes)) {
    const locked = path.join(shapes, name, 'locked');
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o755);
  }
}
