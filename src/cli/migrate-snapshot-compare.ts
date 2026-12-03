// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Compares two snapshots of git's own answers taken around migrate's move and names every way git's view
// ABOUTME: changed: its identity, a worktree gone, an input or a setting, a git failure, a file exposed or hidden.
import fs from 'fs';
import { LEGACY } from '../intelligence/legacy-compat';
import type { Snapshot, Worktree } from './migrate-snapshot';

/** The closed list of refusals the comparison names (the s114 design, s114-m05). */
export const REFUSAL_KINDS = [
  'identity',
  'worktree missing',
  'input',
  'setting',
  'git failed',
  'exposed',
  'hidden',
] as const;
export type RefusalKind = (typeof REFUSAL_KINDS)[number];

/** The settings whose change refuses; any other change in the config list is a note. */
export const REFUSING_SETTINGS = [
  'core.excludesfile',
  'core.ignorecase',
  'core.precomposeunicode',
  'core.worktree',
  'core.bare',
  'extensions.worktreeconfig',
] as const;

export interface Refusal {
  readonly kind: RefusalKind;
  readonly detail: string;
}

export interface Comparison {
  readonly refusals: readonly Refusal[];
  readonly notes: readonly string[];
}

export interface CompareOptions {
  /** The record folder's spelling on disk before the move. */
  readonly folder: string;
  /** Whether the after-snapshot was taken after the store's rename as well as the folder's (the default). */
  readonly storeRenamed?: boolean;
  /**
   * False when the after-snapshot was taken with the record back under its old name (s114-m06's third
   * snapshot): paths are then compared as they are, so a change inside the record shows (the build
   * critic A, round 1, finding 2).
   */
  readonly renamed?: boolean;
}

/** Whether a path equals an entry or sits under a folder entry (one ending in /): a set and each path's ancestors. */
export function coverer(list: Iterable<string>): (file: string) => boolean {
  const set = new Set(list);
  return (file) => {
    if (set.has(file)) return true;
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1))
      if (set.has(file.slice(0, i + 1))) return true;
    return false;
  };
}

const shape = (worktree: Worktree) =>
  `${worktree.path}${worktree.bare ? ' (bare)' : ''}${worktree.prunable ? ' (prunable)' : ''}`;

/**
 * Compares a before-snapshot with an after-snapshot and returns every refusal that fired. A file
 * created or deleted between the two refuses nothing; a commit in any worktree changes nothing.
 */
export function compareSnapshots(
  before: Snapshot,
  after: Snapshot,
  options: CompareOptions
): Comparison {
  const refusals: Refusal[] = [];
  const notes: string[] = [];
  // A snapshot git could not finish holds only part of its answers, so nothing else is compared.
  for (const [when, snapshot] of [
    ['before', before],
    ['after', after],
  ] as const)
    if (snapshot.failure)
      refusals.push({ kind: 'git failed', detail: `${when} the move: ${snapshot.failure}` });
  if (refusals.length) return { refusals, notes };

  const [was, is] = [before.identity, after.identity];
  const changed = (['answer', 'gitDir', 'commonDir', 'top', 'prefix'] as const)
    .filter((key) => was[key] !== is[key])
    .map((key) => `${key} ${String(was[key])} -> ${String(is[key])}`);
  const [worktreesBefore, worktreesAfter] = [was.worktrees.map(shape), is.worktrees.map(shape)];
  if (worktreesBefore.join('\n') !== worktreesAfter.join('\n'))
    changed.push(`worktrees ${worktreesBefore.join(', ')} -> ${worktreesAfter.join(', ')}`);
  if (changed.length) refusals.push({ kind: 'identity', detail: changed.join('; ') });
  // A worktree inside the record on a git that prints no prunable line (before 2.31).
  for (const worktree of was.worktrees)
    if (worktree.exists && !is.worktrees.some((now) => now.path === worktree.path && now.exists))
      refusals.push({ kind: 'worktree missing', detail: worktree.path });

  for (const key of Object.keys(before.inputs) as (keyof Snapshot['inputs'])[])
    if (before.inputs[key] !== after.inputs[key])
      refusals.push({
        kind: 'input',
        detail: `${key} ${before.inputs[key]} -> ${after.inputs[key]}`,
      });

  // The value git uses is the last one it reads; keys are compared as git lowercases them.
  const effective = (snapshot: Snapshot) =>
    new Map(snapshot.config.map((entry) => [entry.key.toLowerCase(), entry.value]));
  const [settingsBefore, settingsAfter] = [effective(before), effective(after)];
  for (const key of REFUSING_SETTINGS)
    if (settingsBefore.get(key) !== settingsAfter.get(key))
      refusals.push({
        kind: 'setting',
        detail: `${key} ${settingsBefore.get(key) ?? 'unset'} -> ${settingsAfter.get(key) ?? 'unset'}`,
      });
  notes.push(...configNotes(before, after));

  const prefix = was.prefix;
  if (prefix === null || !was.top) return { refusals, notes };
  // Keys in one Unicode form, so a prefix found by real path meets git's spelling of the same path; a
  // file is reported, and looked for on disk, as git spelled it (the build critic, round 1, finding 1).
  const key = (file: string) => file.normalize('NFC');
  const old = key(`${prefix}${options.folder}`);
  const moved = key(`${prefix}rbook`);
  const oldStore = `${moved}/db/${LEGACY.databaseFile}`;
  // The old folder's spelling on disk to rbook/, and the store's file to its new name.
  const map = (file: string) => {
    const name = key(file);
    if (options.renamed === false) return name;
    const at = name === old || name.startsWith(`${old}/`) ? moved + name.slice(old.length) : name;
    return options.storeRenamed !== false && at === oldStore ? `${moved}/db/rbook.sqlite` : at;
  };
  const listed = (snapshot: Snapshot, kind: '?' | '!') =>
    snapshot.entries.filter(([type]) => type === kind).map(([, file]) => file);
  const ignoredBefore = coverer(listed(before, '!').map(map));
  const visibleBefore = new Set(listed(before, '?').map(map));
  const trackedBefore = new Set(before.tracked.map(map));
  for (const file of listed(after, '?'))
    if (!visibleBefore.has(key(file)) && !trackedBefore.has(key(file)) && ignoredBefore(key(file)))
      refusals.push({ kind: 'exposed', detail: file });
  const inRecord = (name: string) =>
    [old, moved].some((folder) => name === folder || name.startsWith(`${folder}/`));
  const ignoredAfter = coverer(listed(after, '!').map(key));
  // A link counts as itself, whether or not what it points to exists (round 1, finding 6). A folder on
  // the way that became a file or a link means the file is gone as git sees it, since git lists that
  // entry and never a file through it (round 2, finding 2; s114-m06, next step 1012); any other error
  // counts the file as there, so the move refuses rather than throws.
  const present = (file: string) => {
    try {
      let at = was.top as string;
      for (const part of file.split('/').slice(0, -1)) {
        at = `${at}/${part}`;
        if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) return false;
      }
      return fs.lstatSync(`${was.top}/${file}`, { throwIfNoEntry: false }) !== undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOTDIR';
    }
  };
  for (const file of listed(before, '?'))
    if (!inRecord(key(file)) && ignoredAfter(key(file)) && present(file))
      refusals.push({ kind: 'hidden', detail: file });
  return { refusals, notes };
}

/** Each other setting git reads more or fewer times after the move than before, as a note. */
function configNotes(before: Snapshot, after: Snapshot): string[] {
  const counted = (snapshot: Snapshot) => {
    const counts = new Map<string, number>();
    for (const entry of snapshot.config) {
      if ((REFUSING_SETTINGS as readonly string[]).includes(entry.key.toLowerCase())) continue;
      const line = `${entry.key}=${entry.value ?? ''}`;
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    return counts;
  };
  const [was, is] = [counted(before), counted(after)];
  const notes: string[] = [];
  for (const [line, count] of was)
    if ((is.get(line) ?? 0) < count) notes.push(`after the move git no longer reads ${line}`);
  for (const [line, count] of is)
    if ((was.get(line) ?? 0) < count) notes.push(`after the move git newly reads ${line}`);
  return notes;
}
