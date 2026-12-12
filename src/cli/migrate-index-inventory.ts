// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reads stage tuples and flags without losing significant Git path bytes.
// ABOUTME: Identifies ambiguous index paths without choosing a spelling or changing the index.
import fs from 'fs';
import path from 'path';
import { git, literal, type GitContext, type IndexEntry } from './migrate-git';
import { indexLinkTargets } from './migrate-index-paths';

export interface MoveIndexInventory {
  readonly source: IndexEntry[];
  readonly target: IndexEntry[];
  readonly ancestors: Map<string, IndexEntry[]>;
  readonly ambiguousSource: string[];
  readonly ambiguousTarget: string[];
  readonly ambiguousAncestors: string[];
  readonly sourceGitlink: string | undefined;
  readonly sourceGitlinkExact: boolean;
}

/** Read and write stored flags without Git vivifying materialized sparse paths. */
export function gitIndex(context: GitContext, args: string[], input?: Buffer | number): string {
  return git(context.top, ['-c', 'core.sparseCheckout=false', ...args], context.env, input);
}

interface RawEntry {
  readonly mode: string;
  readonly sha: string;
  readonly stage: string;
  /** The Git path bytes, represented as a Latin-1 string to preserve them in the parser. */
  readonly rawPath: string;
  readonly components: readonly string[];
  readonly flags: number;
}

const toRaw = (value: string): string => Buffer.from(value, 'utf8').toString('latin1');
const fromRaw = (value: string): string => Buffer.from(value, 'latin1').toString('utf8');
const roundTrips = (raw: string, decoded: string): boolean => raw === toRaw(decoded);

function quotedPath(raw: string): string {
  const decoded = fromRaw(raw);
  return roundTrips(raw, decoded)
    ? JSON.stringify(decoded)
    : `${JSON.stringify(decoded)} (invalid UTF-8 bytes: ${Buffer.from(raw, 'latin1').toString('hex')})`;
}

/**
 * Git prints a stage header and raw NUL-terminated path, then optional debug lines.
 * The filename can contain a tab or newline, so consume its NUL before reading any debug text.
 */
function* indexRows(output: string, debug = false): Iterable<RawEntry> {
  const header = /([0-7]{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([0-3])\t/y;
  const details =
    / {2}ctime: [^\n]*\n {2}mtime: [^\n]*\n {2}dev: [^\n]*\n {2}uid: [^\n]*\n {2}size: [0-9]+\tflags: ([0-9a-f]{1,8})\n/y;
  for (let offset = 0; offset < output.length; ) {
    header.lastIndex = offset;
    const tuple = header.exec(output);
    if (!tuple) throw new Error('Git returned an unreadable index stage tuple.');
    const end = output.indexOf('\0', header.lastIndex);
    if (end <= header.lastIndex)
      throw new Error('Git returned an index path without a NUL delimiter.');
    const rawPath = output.slice(header.lastIndex, end);
    const components = rawPath.split('/');
    if (components.some((part) => !part || part === '.' || part === '..'))
      throw new Error(`Git returned an invalid index path ${quotedPath(rawPath)}.`);
    offset = end + 1;
    let flags = 0;
    if (debug) {
      details.lastIndex = offset;
      const stat = details.exec(output);
      if (!stat) throw new Error(`Git returned unreadable index flags for ${quotedPath(rawPath)}.`);
      flags = Number.parseInt(stat[1], 16);
      offset = details.lastIndex;
    }
    yield { mode: tuple[1], sha: tuple[2], stage: tuple[3], rawPath, components, flags };
  }
}

/** A conservative screen. Filesystem identity decides whenever both paths exist. */
export function foldIndexPath(value: string): string {
  return Array.from(value.normalize('NFC'), (point) =>
    point.toLowerCase().toUpperCase().toLowerCase()
  )
    .join('')
    .normalize('NFC');
}

function fileIdentity(file: fs.PathLike): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

/** Exact live identity, including a path Git spells differently from the worktree. */
export function indexPathIdentity(context: GitContext, name: string): string | null {
  return fileIdentity(path.join(context.top, name));
}

type Relation = 'exact' | 'possible alias' | 'outside';

function pathMatcher(context: GitContext) {
  const top = toRaw(path.resolve(context.top)) + '/';
  const identities = new Map<string, string | null>();
  const identity = (rawPrefix: string): string | null => {
    let key = identities.get(rawPrefix);
    if (key !== undefined) return key;
    key = fileIdentity(Buffer.from(top + rawPrefix, 'latin1'));
    identities.set(rawPrefix, key);
    return key;
  };

  return (actual: readonly string[], expected: readonly string[]): Relation => {
    let actualPrefix = '';
    let expectedPrefix = '';
    let exact = true;
    for (let index = 0; index < Math.min(actual.length, expected.length); index++) {
      actualPrefix += (index ? '/' : '') + actual[index];
      expectedPrefix += (index ? '/' : '') + expected[index];
      if (actualPrefix === expectedPrefix) continue;
      exact = false;
      const a = identity(actualPrefix);
      const b = identity(expectedPrefix);
      if (a !== null && b !== null) {
        if (a !== b) return 'outside';
        continue;
      }
      const decoded = fromRaw(actual[index]);
      if (
        roundTrips(actual[index], decoded) &&
        foldIndexPath(decoded) !== foldIndexPath(fromRaw(expected[index]))
      )
        return 'outside';
    }
    return exact ? 'exact' : 'possible alias';
  };
}

export function indexPathsMayAlias(context: GitContext, left: string, right: string): boolean {
  const a = toRaw(left).split('/');
  const b = toRaw(right).split('/');
  if (a.length === b.length && pathMatcher(context)(a, b) !== 'outside') return true;
  // A live symlink can cross directories or add path components. Check resolved paths as
  // well as inodes so ordinary hardlinks under different live parents remain distinct.
  const physicalLeft = path.join(context.top, left);
  const physicalRight = path.join(context.top, right);
  const leftId = fileIdentity(physicalLeft);
  if (leftId === null || leftId !== fileIdentity(physicalRight)) return false;
  try {
    return fs.realpathSync.native(physicalLeft) === fs.realpathSync.native(physicalRight);
  } catch {
    return false;
  }
}

function physicalPath(file: fs.PathLike): string | null {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** A Gitlink can name part of the source through a symlink of any path depth. */
function sourceGitlinkLookup(context: GitContext, old: string): (rawPath: string) => boolean {
  let source: { real: string; id: string | null } | null | undefined;
  const top = toRaw(context.top) + '/';
  return (rawPath) => {
    try {
      if (source === undefined) {
        const real = physicalPath(path.join(context.top, old));
        source = real === null ? null : { real, id: fileIdentity(real) };
      }
      if (!source) return false;
      const real = physicalPath(Buffer.from(top + rawPath, 'latin1'));
      if (!real) return false;
      const relative = path.relative(source.real, real);
      if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
        return true;
      // Native names can differ in case or normalization. Compare the actual ancestors as well,
      // so a common textual prefix is never enough and a resolved filesystem identity is retained.
      if (source.id === null) return false;
      for (let ancestor = real; ; ancestor = path.dirname(ancestor)) {
        if (fileIdentity(ancestor) === source.id) return true;
        if (path.dirname(ancestor) === ancestor) return false;
      }
    } catch {
      // A Gitlink for which a native path resolution failed unexpectedly may point into the
      // source. Preserve the guard's uncertainty instead of treating it as an unrelated path.
      return true;
    }
  };
}

export function inspectMoveIndex(
  context: GitContext,
  old: string,
  target: string,
  sourceGitlinksOnly = false
): MoveIndexInventory {
  const source: IndexEntry[] = [];
  const targets: IndexEntry[] = [];
  const ancestors = new Map<string, IndexEntry[]>();
  const ambiguousSource = new Set<string>();
  const ambiguousTarget = new Set<string>();
  const ambiguousAncestors = new Set<string>();
  let sourceGitlink: string | undefined;
  let sourceGitlinkExact = false;
  const sourceRoot = toRaw(old).split('/');
  const targetRoot = toRaw(target).split('/');
  const ancestry = context.prefix.split('/').filter(Boolean);
  const ignorePaths = Array.from({ length: ancestry.length + 1 }, (_, i) =>
    [...ancestry.slice(0, i), '.gitignore'].map(toRaw)
  );
  const relation = pathMatcher(context);
  const linkTarget = indexLinkTargets(context.top);
  const gitlinkWithinSource = sourceGitlinkLookup(context, old);
  const stage = gitIndex(context, ['ls-files', '--stage', '-z', '--full-name', '--']);
  for (const { mode, sha, stage: stageNumber, rawPath, components: actual } of indexRows(stage)) {
    if (sourceGitlinksOnly && mode !== '160000') continue;
    const linked = linkTarget(actual, mode !== '120000');
    let oldMatch = actual.length >= sourceRoot.length ? relation(actual, sourceRoot) : 'outside';
    if (
      oldMatch === 'outside' &&
      ((mode === '160000' && gitlinkWithinSource(rawPath)) ||
        (linked &&
          linked.length >= sourceRoot.length &&
          relation(linked, sourceRoot) !== 'outside'))
    )
      oldMatch = 'possible alias';
    let newMatch = relation(actual, targetRoot);
    if (newMatch === 'outside' && linked && relation(linked, targetRoot) !== 'outside')
      newMatch = 'possible alias';
    let ignore = ignorePaths[actual.length - 1];
    let ignoreMatch = ignore ? relation(actual, ignore) : 'outside';
    if (ignoreMatch === 'outside' && linked) {
      const linkedIgnore = ignorePaths[linked.length - 1];
      if (linkedIgnore && relation(linked, linkedIgnore) !== 'outside') {
        ignore = linkedIgnore;
        ignoreMatch = 'possible alias';
      }
    }
    if (oldMatch === 'outside' && newMatch === 'outside' && ignoreMatch === 'outside') continue;
    const decoded = fromRaw(rawPath);
    const pathEntry = { mode, sha, stage: stageNumber, path: decoded };
    const valid = roundTrips(rawPath, decoded);
    if (oldMatch !== 'outside') {
      const exact = oldMatch === 'exact' && valid;
      if (mode === '160000' && (!sourceGitlink || (exact && !sourceGitlinkExact))) {
        sourceGitlink = quotedPath(rawPath);
        sourceGitlinkExact = exact;
      }
      if (exact) source.push(pathEntry);
      else
        ambiguousSource.add(
          `the indexed source path ${quotedPath(rawPath)} cannot be safely matched to ${JSON.stringify(old)}`
        );
    }
    if (newMatch !== 'outside') {
      if (newMatch === 'exact' && valid) targets.push(pathEntry);
      else
        ambiguousTarget.add(
          `the indexed target path ${quotedPath(rawPath)} cannot be safely matched to ${JSON.stringify(target)}`
        );
    }
    if (ignoreMatch !== 'outside') {
      if (ignoreMatch === 'exact' && valid) {
        const entries = ancestors.get(decoded);
        if (entries) entries.push(pathEntry);
        else ancestors.set(decoded, [pathEntry]);
      } else
        ambiguousAncestors.add(
          `the indexed ancestor ignore path ${quotedPath(rawPath)} cannot be safely matched to ${quotedPath(ignore.join('/'))}`
        );
    }
  }
  return {
    source,
    target: targets,
    ancestors,
    ambiguousSource: [...ambiguousSource],
    ambiguousTarget: [...ambiguousTarget],
    ambiguousAncestors: [...ambiguousAncestors],
    sourceGitlink,
    sourceGitlinkExact,
  };
}

/** Read every literal candidate found, including clean ones. Use stored flags for index writes. */
export function readIndexFlags(
  context: GitContext,
  specs: readonly string[],
  view: 'stored' | 'worktree' = 'stored'
): Map<string, readonly string[]> {
  const byPath = new Map<string, readonly string[]>();
  if (!specs.length) return byPath;
  // The caller's pathspec switches must not suppress this literal query (and thus its flags).
  const env = { ...context.env };
  for (const key of [
    'GIT_LITERAL_PATHSPECS',
    'GIT_GLOB_PATHSPECS',
    'GIT_NOGLOB_PATHSPECS',
    'GIT_ICASE_PATHSPECS',
  ])
    delete env[key];
  const args = ['ls-files', '--stage', '--debug', '-z', '--full-name', '--', ...specs.map(literal)];
  const debug =
    view === 'stored' ? gitIndex({ ...context, env }, args) : git(context.top, args, env);
  for (const { rawPath, flags } of indexRows(debug, true)) {
    const path = fromRaw(rawPath);
    if (!roundTrips(rawPath, path))
      throw new Error(`Cannot read flags for ${quotedPath(rawPath)}.`);
    const names = new Set(byPath.get(path));
    if (flags & 0x8000) names.add('assume-unchanged');
    if (flags & 0x40000000) names.add('skip-worktree');
    if (flags & 0x20000000) names.add('intent-to-add');
    byPath.set(path, [...names]);
  }
  return byPath;
}
