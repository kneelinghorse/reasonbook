// SPDX-License-Identifier: Apache-2.0
// ABOUTME: migrate's check of git's own answers around the move (s114-m06): snapshots before any write and after both
// ABOUTME: renames, in migrate's environment and the caller's, the rename back on a difference, and what the owner is told.
import fs from 'fs';
import path from 'path';
import { LEGACY } from '../intelligence/legacy-compat';
import { gitMarker, LOCATION, runGit } from './migrate-git';
import { cutoverSeams } from './migrate-state';
import { takeSnapshot, type Snapshot, type SnapshotOptions } from './migrate-snapshot';
import { compareSnapshots, type Refusal } from './migrate-snapshot-compare';

export interface Pair {
  /** Whose view of git: migrate's own environment, or the caller's with its location variables. */
  readonly who: 'migrate' | 'caller';
  readonly options: SnapshotOptions;
  readonly before: Snapshot;
}

export interface Check {
  readonly pairs: readonly Pair[];
  /** The record folder's spelling on disk before the move. */
  readonly folder: string;
  /** The location variables the caller set, which its pair runs with. */
  readonly variables: readonly string[];
}

export interface CheckOptions {
  readonly root: string;
  readonly folder: string;
  readonly env: NodeJS.ProcessEnv;
  /** The caller's working folder, where its pair asks git. */
  readonly cwd: string;
  /** The top level migrate's git names, for the progress line; the folder holding .git otherwise. */
  readonly top?: string;
  readonly progress?: (line: string) => void;
}

export interface Found {
  readonly who: Pair['who'];
  readonly refusal: Refusal;
}

const real = (file: string): string | null => {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return null;
  }
};
const within = (file: string, folder: string) =>
  file === folder || file.startsWith(`${folder}${path.sep}`);
const joined = (names: readonly string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];

function gitInstalled(env: NodeJS.ProcessEnv, cwd: string): boolean {
  try {
    runGit(cwd, ['--version'], { ...env, PATH: env.PATH ?? process.env.PATH });
    return true;
  } catch {
    return false;
  }
}

/**
 * The before-snapshot B of each pair, taken before any write. Migrate's own pair runs whenever a
 * .git entry is found at or above the root; the caller's whenever a location variable is set, from
 * the caller's folder. A git failure in B refuses; the caller's pair alone is skipped on git's own
 * "not a git repository", or when git is not installed and no .git entry exists.
 */
export function checkBefore(options: CheckOptions): Check {
  const { root, folder, env, cwd } = options;
  const pairs: Pair[] = [];
  const marker = gitMarker(root);
  if (marker) {
    options.progress?.(`reasonbook migrate: reading git's answers about ${options.top ?? marker}`);
    const pair = { root, env, folder };
    const before = takeSnapshot({ ...pair, repositories: true });
    if (before.failure)
      throw new Error(
        `Refusing migration because git could not answer before the move: ${before.failure}. Fix that, then retry; nothing was moved.`
      );
    pairs.push({ who: 'migrate', options: pair, before });
  }
  const variables = LOCATION.filter((name) => env[name] !== undefined);
  if (variables.length) {
    // After the rename that folder is gone, so git could not be asked there again (a carried note).
    const record = real(path.join(root, folder));
    const here = real(cwd);
    if (record && here && within(here, record))
      throw new Error(
        `Refusing migration because ${joined(variables)} ${variables.length > 1 ? 'are' : 'is'} set and migrate runs from ${cwd}, inside the record folder the move renames, where git could not be asked again after it. Run it from the project root; nothing was moved.`
      );
    options.progress?.(
      `reasonbook migrate: reading git's answers from ${cwd}, with ${joined(variables)} as set`
    );
    const pair = { root, env, folder, from: cwd };
    const before = takeSnapshot({ ...pair, repositories: true });
    const skipped =
      before.identity.answer === 'not a git repository' ||
      (before.failure !== undefined && !marker && !gitInstalled(env, root));
    if (!skipped) {
      if (before.failure)
        throw new Error(
          `Refusing migration because git could not answer before the move, with ${joined(variables)} as set: ${before.failure}. Fix that, then retry; nothing was moved.`
        );
      pairs.push({ who: 'caller', options: pair, before });
    }
  }
  return { pairs, folder, variables };
}

/** The top level a pair lists, naming the caller's variables for its pair (critic B, round 1). */
const progressTop = (pair: Pair, check: Check) =>
  `${pair.before.identity.top ?? pair.options.from ?? pair.options.root}${pair.who === 'caller' ? `, with ${joined(check.variables)} as set` : ''}`;

/** The after-snapshot A of each pair, after both renames, and what its comparison with B found. */
export function checkAfter(
  check: Check,
  progress?: (line: string) => void
): { found: Found[]; notes: string[] } {
  const found: Found[] = [];
  const notes = new Set<string>();
  for (const pair of check.pairs) {
    progress?.(
      `reasonbook migrate: reading git's answers about ${progressTop(pair, check)}, after the move`
    );
    const after = takeSnapshot(pair.options);
    const comparison = compareSnapshots(pair.before, after, { folder: check.folder });
    found.push(...comparison.refusals.map((refusal) => ({ who: pair.who, refusal })));
    for (const note of comparison.notes) notes.add(note);
  }
  return { found, notes: [...notes] };
}

/**
 * The third snapshot, taken with the record back and the lock still held: 'move' when every pair
 * answers as in B, 'changing' when one does not, null when git could not say (only the attribution
 * is lost then).
 */
export function attribute(
  check: Check,
  progress?: (line: string) => void
): 'move' | 'changing' | null {
  let unknown = false;
  for (const pair of check.pairs) {
    progress?.(
      `reasonbook migrate: reading git's answers about ${progressTop(pair, check)}, again`
    );
    const back = takeSnapshot(pair.options);
    if (back.failure) unknown = true;
    // The record is back under its old name, so paths are compared as they are (critic A, round 1,
    // finding 2): a change made inside the record during the move shows too.
    else if (
      compareSnapshots(pair.before, back, { folder: check.folder, renamed: false }).refusals.length
    )
      return 'changing';
  }
  return unknown ? null : 'move';
}

/** The refusal's first sentence: each difference as "<kind>: <detail>", up to ten. */
export function refusalHead(check: Check, found: readonly Found[]): string {
  const shown = found
    .slice(0, 10)
    .map(
      ({ who, refusal }) =>
        `${refusal.kind}: ${refusal.detail}${who === 'caller' ? ` (with ${joined(check.variables)} as set)` : ''}`
    );
  return `Refusing migration because renaming ${check.folder}/ to rbook/ changes git's answers about this project: ${shown.join('; ')}${found.length > 10 ? '; …' : ''}.`;
}

/** The refusal once the record is back: its differences, whether the move caused them, and that nothing moved. */
export function checkRefusal(
  check: Check,
  found: readonly Found[],
  attribution: 'move' | 'changing' | null
): string {
  const { folder } = check;
  // A git that failed after the move may have failed for its own reasons, so the move is not blamed
  // (critic B, round 1).
  const moveCaused =
    attribution === 'move' && !found.some(({ refusal }) => refusal.kind === 'git failed');
  const cause = moveCaused
    ? ` With the record back in place git answers as it did before, so the move itself causes this: something git reads or applies depends on the folder being named ${folder}/. Move such files and settings out of ${folder}/, or give each ${folder}/ ignore rule an rbook/ twin, then retry.`
    : attribution === 'changing'
      ? ' With the record back in place git still answers differently from before, so something else changed the repository while migrate ran; retry once nothing else is changing it.'
      : '';
  return `${refusalHead(check, found)}${cause} migrate renamed the record back; nothing was moved.`;
}

const strayFolder = (reason: string, source: string, destination: string) =>
  `${reason} migrate could not rename the record back: ${source} appeared during the move, likely written by an agent session still using the old path, so it may hold fresh work. The record is at ${destination}. Move ${source} aside, run reasonbook migrate --apply again (recovery renames the record back and the move is tried once more), then put those files into the record folder, wherever it now is.`;

/**
 * Renames the store and then the folder back, after rollback's own two checks that neither rename
 * would overwrite anything (migrate-rollback.ts). A path that appeared during the move keeps the
 * record where it is, with the guard and journal, and the refusal says what to do.
 */
export function renameBack(source: string, destination: string, reason: string): void {
  const store = path.join(destination, 'db', 'rbook.sqlite');
  const old = path.join(destination, 'db', LEGACY.databaseFile);
  if (fs.lstatSync(source, { throwIfNoEntry: false }))
    throw new Error(strayFolder(reason, source, destination));
  if (fs.lstatSync(old, { throwIfNoEntry: false }))
    throw new Error(
      `${reason} migrate could not rename the record back: ${old} appeared during the move. It is another program's database, not the record's, which is ${store}. Inspect it and move it aside, then run reasonbook migrate --apply again.`
    );
  try {
    fs.renameSync(store, old);
    cutoverSeams.atCheck('store back');
    fs.renameSync(destination, source);
  } catch (error) {
    // The old folder can appear between the two renames back too (critic A, round 1, finding 6).
    if (fs.lstatSync(source, { throwIfNoEntry: false }))
      throw new Error(strayFolder(reason, source, destination));
    throw new Error(
      `${reason} migrate could not rename the record back: ${(error as Error).message}`
    );
  }
  cutoverSeams.atCheck('folder back');
}

type Named = readonly [file: string, what: string];

/**
 * The files git itself names in B whose real path lies inside the record: its config files, git
 * directory, common directory, worktrees and ignore files. The dry run cannot rename, so these are
 * what it can say the apply may refuse over; a config file setting nothing the comparison refuses on
 * is named too (the planning critic, round 3, finding 3).
 */
export function predicted(check: Check, root: string): string[] {
  const record = real(path.join(root, check.folder));
  if (!record) return [];
  const lines = new Set<string>();
  for (const { before } of check.pairs) {
    const named: Named[] = [
      ...before.config
        .filter((entry) => entry.origin.startsWith('file:'))
        .map((entry): Named => [entry.origin.slice('file:'.length), 'git reads settings from']),
      ...[before.identity.gitDir, before.identity.commonDir]
        .filter((dir): dir is string => Boolean(dir))
        .map((dir): Named => [dir, "git's repository is"]),
      ...before.identity.worktrees.map((tree): Named => [tree.path, 'git has a worktree at']),
      ...[before.inputFiles.infoExclude, before.inputFiles.excludes]
        .filter(Boolean)
        .map((file): Named => [file, 'git reads ignore rules from']),
    ];
    for (const [file, what] of named) {
      const at = real(file);
      if (at && within(at, record))
        lines.add(
          `the apply may refuse: ${what} ${file}, inside ${check.folder}/, which the move renames.`
        );
    }
  }
  return [...lines];
}

/**
 * What the check cannot judge, said rather than refused: inner repositories git does not read for
 * this one, and any setting whose value names a path inside the record (a core.hooksPath there
 * stops running its hooks). A value that cannot be resolved is no note.
 */
export function checkNotes(check: Check, root: string): string[] {
  const notes: string[] = [];
  const first = check.pairs[0]?.before;
  if (!first) return notes;
  const inner = [...first.gitlinks, ...first.innerRepositories];
  if (inner.length)
    notes.push(
      `migrate did not check ${inner.length} inner repositor${inner.length === 1 ? 'y' : 'ies'} (${inner.slice(0, 10).join(', ')}${inner.length > 10 ? ', …' : ''}): git reads each one's rules and settings separately, so any it reads from ${check.folder}/ stop applying after the move; check them then.`
    );
  const record = real(path.join(root, check.folder));
  if (!record) return notes;
  const base = first.identity.top ?? root;
  const home = check.pairs[0].options.env.HOME;
  for (const { key, value } of first.config) {
    if (!value) continue;
    const resolved = value.startsWith('~/')
      ? home && path.join(home, value.slice(2))
      : path.resolve(base, value);
    const at = resolved ? real(resolved) : null;
    if (at && within(at, record))
      notes.push(
        `git's setting ${key} = ${value} names ${at}, inside ${check.folder}/; after the move it names nothing there${key === 'core.hookspath' ? ', so those hooks stop running' : ''}. Point it at rbook/ once the move is done.`
      );
  }
  return notes;
}
