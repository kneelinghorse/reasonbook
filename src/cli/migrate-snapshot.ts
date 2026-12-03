// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Takes a snapshot of git's own answers about a project: its identity and worktrees, the bytes and
// ABOUTME: settings its ignore rules come from, its config, what it ignores and what it tracks under the record.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { gitEnvironment, runGit, type GitRun } from './migrate-git';

/**
 * The commands a snapshot runs that an older git lacks, each with the first release that has it,
 * read from git's release notes and its documentation at each release tag (s114-m05; the evidence is
 * in rbook/research/2026-12-s114-build/m05/). The newest sets the floor.
 */
export const SNAPSHOT_COMMANDS = [
  { command: 'rev-parse --git-common-dir', since: '2.5.0' },
  { command: 'rev-parse --git-path', since: '2.5.0' },
  { command: 'worktree list --porcelain', since: '2.7.0' },
  { command: 'config --list --show-origin', since: '2.8.0' },
  { command: 'status --porcelain=v2', since: '2.11.0' },
  { command: 'rev-parse --absolute-git-dir', since: '2.13.0' },
  { command: 'status --ignored=matching', since: '2.16.0' },
  { command: 'status --no-renames', since: '2.18.0' },
] as const;
export const GIT_FLOOR = '2.18.0';

const STATUS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  'status',
  '--porcelain=v2',
  '-z',
  '--ignored=matching',
  '--untracked-files=all',
  '--ignore-submodules=all',
  '--no-renames',
];

/** 'unknown' only with a failure: a snapshot that failed before its identity was complete (round 2, finding 4). */
export type IdentityAnswer =
  | 'work tree'
  | 'not a git repository'
  | 'not a work tree'
  | 'bare'
  | 'unknown';

export interface Worktree {
  readonly path: string;
  readonly bare: boolean;
  readonly prunable: boolean;
  /** Whether the path is on disk, so a worktree a rename took away shows on a git that prints no prunable line. */
  readonly exists: boolean;
}

export interface Identity {
  /** "not a git repository", "not a work tree" and bare are answers that are kept, not failures. */
  readonly answer: IdentityAnswer;
  readonly gitDir: string | null;
  readonly commonDir: string | null;
  /** Git's top level; null outside a work tree, or when git prints none (an older git, in a bare repository). */
  readonly top: string | null;
  /** The project root under the top level, with a trailing slash ('' at the top); null when it is not under it. */
  readonly prefix: string | null;
  readonly worktrees: readonly Worktree[];
}

export interface ConfigEntry {
  /** As git names it, a relative file resolved against the top level, where git prints it from. */
  readonly origin: string;
  readonly key: string;
  readonly value: string | null;
}

export type Entry = readonly ['?' | '!', string];

export interface Snapshot {
  readonly identity: Identity;
  /** Digests of the bytes git reads its rules from, and the two settings that change how it matches names. */
  readonly inputs: Readonly<
    Record<'infoExclude' | 'excludes' | 'ignorecase' | 'precomposeUnicode', string>
  >;
  readonly config: readonly ConfigEntry[];
  /** The files git reads those rules from, by the names it opens (for s114-m06's dry-run prediction). */
  readonly inputFiles: Readonly<Record<'infoExclude' | 'excludes', string>>;
  /** What status lists: '?' untracked and visible, '!' ignored; paths from the top level, as git spells them. */
  readonly entries: readonly Entry[];
  /** The tracked entries under the record's old and new folders. */
  readonly tracked: readonly string[];
  /** Gitlinks among all tracked entries, and untracked folders holding a .git entry (with `repositories`). */
  readonly gitlinks: readonly string[];
  readonly innerRepositories: readonly string[];
  /** Set when git failed; the snapshot then holds only what was read before. */
  readonly failure?: string;
}

export interface SnapshotOptions {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  /** The record folder's spelling on disk before the move. */
  readonly folder: string;
  /**
   * Run every command from this folder, in env as given but for GIT_CONFIG, and locate the record under
   * git's top level by real path (s114-m06's pair in the caller's environment). Without it, git runs
   * in migrate's environment, from the project root for rev-parse and from the top level for the rest.
   */
  readonly from?: string;
  /** Also list gitlinks and inner repositories (the before-snapshot only). */
  readonly repositories?: boolean;
}

const NONE: Snapshot['inputs'] = {
  infoExclude: 'none',
  excludes: 'none',
  ignorecase: 'unset',
  precomposeUnicode: 'unset',
};

/** A failure of git, or of finding where git stands; the snapshot records it and never passes it. */
class GitFailure extends Error {}

/**
 * Text git printed, decoded once from the bytes runGit keeps: a path stays as git spells it, to open
 * and to run in; the comparison normalizes its keys (the build critic, round 1, finding 1).
 */
const decode = (latin1: string) => Buffer.from(latin1, 'latin1').toString('utf8');
const zSplit = (out: string) => out.split('\0').filter(Boolean);
const line = (out: string) => decode(out.replace(/\n$/, ''));

/** A file's bytes as a short digest, or the error code that kept git from reading it, as git would meet it. */
function digest(file: string): string {
  if (!file) return 'none';
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'unreadable';
  }
}

/** A path git printed relative to `base`, joined as written: the OS, not this process, resolves a `..`. */
const asOpened = (base: string, printed: string) =>
  printed.startsWith('/') ? printed : `${base}/${printed}`;

function versionOf(env: NodeJS.ProcessEnv, cwd: string): number[] | null {
  try {
    const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(
      runGit(cwd, ['--version'], env).stdout
    );
    return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
  } catch {
    return null;
  }
}

const older = (version: readonly number[], than: string) => {
  const need = than.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (version[i] !== need[i]) return version[i] < need[i];
  return false;
};

type Run = (cwd: string, args: string[], ok?: readonly number[]) => GitRun;

/**
 * Takes the snapshot. Git failing is recorded in `failure`, never thrown, so a caller decides; the
 * answers git gives about where it stands are kept as answers.
 */
export function takeSnapshot(options: SnapshotOptions): Snapshot {
  const env: NodeJS.ProcessEnv = options.from
    ? { ...options.env, GIT_OPTIONAL_LOCKS: '0' }
    : gitEnvironment(options.env);
  // An exported GIT_CONFIG makes every config read see one file only (probe M, N5), and git's
  // messages are matched in English (the build critic, round 1, finding 8).
  delete env.GIT_CONFIG;
  env.LC_ALL = 'C';
  if (env.PATH === undefined && process.env.PATH !== undefined) env.PATH = process.env.PATH;
  const idFrom = options.from ?? options.root;
  let identity: Identity = {
    answer: 'unknown',
    gitDir: null,
    commonDir: null,
    top: null,
    prefix: null,
    worktrees: [],
  };
  let inputs = NONE;
  let inputFiles = { infoExclude: '', excludes: '' };
  let config: ConfigEntry[] = [];
  const empty = { entries: [], tracked: [], gitlinks: [], innerRepositories: [] };

  /** git's answer; any exit outside `ok` throws a failure naming the command and git's words. */
  const run: Run = (cwd, args, ok = [0]) => {
    let result: GitRun;
    try {
      result = runGit(cwd, args, env);
    } catch (error) {
      // A folder that is gone reads to spawn like a missing git; say which (round 1, finding 10).
      throw new GitFailure(
        fs.existsSync(cwd)
          ? (error as Error).message
          : `git cannot run in ${cwd}, which no longer exists`
      );
    }
    if (result.status !== null && ok.includes(result.status)) return result;
    const words = result.stderr.trim().split('\n')[0] || `exit ${result.status}`;
    throw new GitFailure(`git ${args.join(' ')} failed in ${cwd}: ${words}`);
  };
  try {
    // rev-parse prints an option it does not know back as an answer, so an older git is refused by
    // its version before any command runs.
    const version = versionOf(env, idFrom);
    if (version && older(version, GIT_FLOOR))
      throw new GitFailure(
        `git ${version.join('.')} is older than ${GIT_FLOOR}, the first release with every git command migrate's check runs (the newest is status --no-renames); install git ${GIT_FLOOR} or later`
      );
    const idArgs = [
      'rev-parse',
      '--is-inside-work-tree',
      '--is-bare-repository',
      '--absolute-git-dir',
      '--git-common-dir',
    ];
    const id = run(idFrom, idArgs, [0, 128]);
    if (id.status !== 0) {
      if (/not a git repository/i.test(id.stderr))
        return {
          identity: { ...identity, answer: 'not a git repository' },
          inputs,
          inputFiles,
          config,
          ...empty,
        };
      throw new GitFailure(
        `git ${idArgs.join(' ')} failed in ${idFrom}: ${id.stderr.trim().split('\n')[0]}`
      );
    }
    const [inside, bare, gitDir = '', commonDir = ''] = decode(id.stdout).split('\n');
    const answer: IdentityAnswer =
      bare === 'true' ? 'bare' : inside === 'true' ? 'work tree' : 'not a work tree';
    let top: string | null = null;
    // From a given folder git may stand outside the work tree it names (GIT_DIR and GIT_WORK_TREE), so
    // the top level is asked there too and the listing runs whenever git names one (critic round 4).
    // Inside a work tree a failure to name it is a failure, never "no top level" (round 1, finding 2).
    if (answer === 'work tree' || options.from) {
      const shown = run(
        idFrom,
        ['rev-parse', '--show-toplevel'],
        answer === 'work tree' ? [0] : [0, 128]
      );
      // Outside a work tree, exit 128 is no top level only in git's own words for it; any other 128
      // fails, read in the C locale (the build critic, round 2, finding 1).
      if (shown.status === 128 && !/must be run in a work tree/.test(shown.stderr))
        throw new GitFailure(
          `git rev-parse --show-toplevel failed in ${idFrom}: ${shown.stderr.trim().split('\n')[0]}`
        );
      // An empty answer is no top level (older gits print nothing in a bare repository).
      top = shown.status === 0 ? line(shown.stdout) || null : null;
    }
    identity = {
      answer,
      gitDir,
      commonDir: asOpened(idFrom, commonDir),
      top,
      prefix: top ? prefixOf(options, top, run) : null,
      worktrees: worktrees(run(idFrom, ['worktree', 'list', '--porcelain']).stdout),
    };
    const rest = options.from ?? top ?? options.root;
    const flag = (key: string) =>
      run(rest, ['config', '--bool', '--get', key], [0, 1]).stdout.trim() || 'unset';
    inputFiles = {
      infoExclude: asOpened(
        idFrom,
        line(run(idFrom, ['rev-parse', '--git-path', 'info/exclude']).stdout)
      ),
      excludes: excludesFile(rest, top ?? rest, env, run),
    };
    inputs = {
      infoExclude: digest(inputFiles.infoExclude),
      excludes: digest(inputFiles.excludes),
      ignorecase: flag('core.ignorecase'),
      precomposeUnicode: flag('core.precomposeUnicode'),
    };
    config = configList(run(rest, ['config', '--list', '--show-origin', '-z']).stdout, top ?? rest);
    // No listing of a tree whose record is elsewhere: the comparison reads none of it (finding 4).
    if (!top || identity.prefix === null) return { identity, inputs, inputFiles, config, ...empty };
    const entries: Entry[] = zSplit(run(rest, STATUS).stdout)
      .filter((entry) => entry[0] === '?' || entry[0] === '!')
      .map((entry) => [entry[0] as '?' | '!', decode(entry.slice(2))]);
    const tracked = zSplit(
      run(rest, [
        'ls-files',
        '-z',
        '--full-name',
        '--',
        ...[options.folder, 'rbook'].map((name) => `:(top,literal)${identity.prefix}${name}`),
      ]).stdout
    ).map(decode);
    if (!options.repositories)
      return {
        identity,
        inputs,
        inputFiles,
        config,
        entries,
        tracked,
        gitlinks: [],
        innerRepositories: [],
      };
    const gitlinks = zSplit(
      run(rest, ['ls-files', '-s', '-z', '--full-name', '--', ':(top)']).stdout
    )
      .filter((entry) => entry.startsWith('160000 '))
      .map((entry) => decode(entry.slice(entry.indexOf('\t') + 1)));
    const innerRepositories = entries
      .filter(
        ([kind, file]) => kind === '?' && file.endsWith('/') && fs.existsSync(`${top}/${file}.git`)
      )
      .map(([, file]) => file);
    return { identity, inputs, inputFiles, config, entries, tracked, gitlinks, innerRepositories };
  } catch (error) {
    if (!(error instanceof GitFailure)) throw error;
    return { identity, inputs, inputFiles, config, ...empty, failure: error.message };
  }
}

/**
 * The project root's place under the top level, with a trailing slash; null when it is not under it.
 * From the project root git names it; in the given-folder mode it is found by real path, and a path
 * that cannot be resolved is a failure, never "not under it" (the build critic, round 1, finding 2).
 */
function prefixOf(options: SnapshotOptions, top: string, run: Run): string | null {
  if (!options.from) return line(run(options.root, ['rev-parse', '--show-prefix']).stdout);
  let rel: string;
  try {
    rel = path.relative(fs.realpathSync.native(top), fs.realpathSync.native(options.root));
  } catch (error) {
    throw new GitFailure(
      `migrate cannot find the project under git's top level ${top}: ${(error as Error).message}`
    );
  }
  // "..proj" is a folder under the top level, not a step out of it (round 1, finding 5).
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel ? `${rel.split(path.sep).join('/')}/` : '';
}

/** `worktree list --porcelain` read line by line (no -z, which git 2.36 added): path, bare and prunable. */
function worktrees(out: string): Worktree[] {
  const found: Worktree[] = [];
  for (const block of decode(out).split(/\n\n/)) {
    const lines = block.split('\n');
    const head = lines.find((line) => line.startsWith('worktree '));
    if (!head) continue;
    const at = head.slice('worktree '.length);
    found.push({
      path: at,
      bare: lines.includes('bare'),
      prunable: lines.some((line) => line === 'prunable' || line.startsWith('prunable ')),
      exists: fs.existsSync(at),
    });
  }
  return found;
}

/** The excludes file by the name git opens: core.excludesFile, else git's default under XDG_CONFIG_HOME or HOME. */
function excludesFile(cwd: string, top: string, env: NodeJS.ProcessEnv, run: Run): string {
  const set = run(cwd, ['config', '--path', '--get', 'core.excludesFile'], [0, 1]);
  // Set and empty, git reads no excludes file (the build critic, round 1, finding 7).
  if (set.status === 0)
    return set.stdout === '\n' || set.stdout === '' ? '' : asOpened(top, line(set.stdout));
  if (env.XDG_CONFIG_HOME) return `${env.XDG_CONFIG_HOME}/git/ignore`;
  return env.HOME ? `${env.HOME}/.config/git/ignore` : '';
}

/** `config --list --show-origin -z`: origin, then key and value split at the first newline. */
function configList(out: string, top: string): ConfigEntry[] {
  const parts = out.split('\0');
  const entries: ConfigEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = decode(parts[i]);
    const item = decode(parts[i + 1]);
    const newline = item.indexOf('\n');
    entries.push({
      // git prints a file under the work tree relative to the top level (critic round 4, trap 3).
      origin: /^file:[^/]/.test(origin) ? `file:${asOpened(top, origin.slice(5))}` : origin,
      key: newline < 0 ? item : item.slice(0, newline),
      value: newline < 0 ? null : item.slice(newline + 1),
    });
  }
  return entries;
}
