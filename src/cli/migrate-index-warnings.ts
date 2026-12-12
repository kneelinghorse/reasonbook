// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reads staged and working-tree ignore rules for migration's pending-index warning.
// ABOUTME: The warning remains advisory and must not fetch missing blobs or change the index.
import fs from 'fs';
import path from 'path';
import { LEGACY } from '../intelligence/legacy-compat';
import { git, gitContext, literal, stagedEntries, type GitContext } from './migrate-git';
import { readIndexFlags } from './migrate-index-inventory';
import { twinsOf } from './migrate-ignore';
import type { IndexOutcome } from './migrate-index';

const REGULAR = new Set(['100644', '100755']);

/**
 * A blob read for wording only (s114-m04, the build critic, round 3, finding 1): it never fetches, as
 * a sparse, blobless clone may lack a skipped file's blob and an offline fetch fails, and it answers
 * null instead of throwing, so no warning's wording can refuse a move.
 */
export function blobForWording(context: GitContext, sha: string): string | null {
  try {
    return git(context.top, ['cat-file', 'blob', sha], {
      ...context.env,
      GIT_NO_LAZY_FETCH: '1',
    });
  } catch {
    return null;
  }
}
/**
 * s114-m04 (the build critic, round 1, finding 1): the .gitignore files above the record whose index
 * entry holds rbook/ lines the file on disk lacks, which git commit -a could commit as they are on
 * disk, without those lines. Only a stage-0, regular entry that normal Git treats as unflagged
 * counts. Git's sparse view can clear a stored skip-worktree bit when the file is materialized.
 * Null outside a work tree; empty when git cannot run, which says nothing.
 */
export function twinsOnlyInIndex(
  root: string,
  env: NodeJS.ProcessEnv,
  folder: string = LEGACY.recordDirectory
): string[] | null {
  let context: GitContext | null;
  try {
    context = gitContext(root, env);
  } catch {
    return [];
  }
  if (!context) return null;
  const found: string[] = [];
  for (let dirRel = context.prefix; ; dirRel = dirRel.replace(/[^/]+\/$/, '')) {
    const file = `${dirRel}.gitignore`;
    // A file migrate cannot read, or a git call that fails, is not named: git commit -a cannot take
    // an unreadable file either, and this only words a warning, so it never refuses the retry it
    // reports on (settled item 9; the build critic, round 2, finding 1).
    try {
      if (holdsTwinsTheDiskLacks(context, file, context.prefix.slice(dirRel.length) + folder))
        found.push(file);
    } catch {
      // not named
    }
    if (!dirRel) break;
  }
  return found;
}

function holdsTwinsTheDiskLacks(context: GitContext, file: string, rel: string): boolean {
  const entries = stagedEntries(context, literal(file)).filter((entry) => entry.path === file);
  const onDisk = path.join(context.top, file);
  if (
    entries.length !== 1 ||
    entries[0].stage !== '0' ||
    !REGULAR.has(entries[0].mode) ||
    !fs.lstatSync(onDisk, { throwIfNoEntry: false })?.isFile()
  )
    return false;
  const flags = readIndexFlags(context, [file], 'worktree').get(file);
  if (!flags || flags.length) return false;
  const lacking = twinsOf(fs.readFileSync(onDisk, 'latin1'), rel, context.ignorecase).added;
  const text = blobForWording(context, entries[0].sha);
  if (text === null) return false;
  const held = new Set(text.split('\n'));
  return lacking.some((line) => held.has(line));
}

export type OldPaths = 'tracked' | 'empty' | 'unknown';

/**
 * s114-m04 (case 6): what each command does while the index lists the record under its old folder.
 * git commit -a leaves an entry flagged skip-worktree or assume-unchanged where it is, since it does
 * not read the disk for one (the build critic, round 1, finding 3).
 */
const DELETIONS =
  "git sees the move as deletions plus new files, so git add -A would drop every tracked file the new folder's rules ignore, and git commit -a, which commits the deletions without the new files, every tracked file under the record; both leave an entry flagged skip-worktree or assume-unchanged at its old path";

export const noTrackedPaths = (old: string) =>
  `Git's index has no tracked old paths to rewrite under ${old}/.`;

export function waiting(
  pending: string[],
  old: string,
  source: OldPaths,
  ancestorAmbiguous = false
): IndexOutcome {
  const retry = 'rerun the same reasonbook migrate --apply command';
  const why = pending.join('; ');
  const left =
    source === 'empty'
      ? `${noTrackedPaths(old)} The index step waits because ${why}. Once resolved, ${retry}.${
          ancestorAmbiguous
            ? ' Avoid git add -A and git commit -a until you have checked the staged ancestor ignore paths.'
            : ''
        }`
      : `Git's index ${source === 'tracked' ? 'still lists' : 'may still list'} the record under ${old}/. The index step waits because ${why}. Resolve the issue and ${retry}. Until it records the move, do not commit with git add -A or git commit -a: ${DELETIONS}.`;
  return {
    done: false,
    pending,
    left: [left],
  };
}
