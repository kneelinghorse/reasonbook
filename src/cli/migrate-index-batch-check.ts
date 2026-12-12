// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Validates a proposed migration batch against a disposable copy of the Git index.
// ABOUTME: Git can report a successful update while skipping a protected path and writing the rest.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runGit, type GitContext } from './migrate-git';
import { gitIndex } from './migrate-index-inventory';

// index-info adds the assume-unchanged flag under core.ignoreStat, even for an unflagged move.
export const INDEX_INFO_ARGS = [
  '-c',
  'core.ignoreStat=false',
  'update-index',
  '-z',
  '--index-info',
] as const;

function tuplePath(tuple: string): string {
  const tab = tuple.indexOf('\t');
  if (tab < 0) throw new Error('Git returned a malformed stage tuple for the proposed batch.');
  return tuple.slice(tab + 1);
}

/** Compare every raw staged tuple. Git can also evict an unrelated file in a path collision. */
function unexpectedPath(input: Buffer, before: string, after: string): string | undefined {
  const edits = new Map<string, string | null>();
  for (const instruction of input.toString('latin1').split('\0').filter(Boolean)) {
    edits.set(tuplePath(instruction), instruction.startsWith('0 ') ? null : instruction);
  }
  const expected = new Set<string>();
  for (const tuple of before.split('\0').filter(Boolean))
    if (!edits.has(tuplePath(tuple))) expected.add(tuple);
  for (const tuple of edits.values()) if (tuple !== null) expected.add(tuple);
  for (const tuple of after.split('\0').filter(Boolean))
    if (!expected.delete(tuple)) return tuplePath(tuple);
  for (const tuple of expected) return tuplePath(tuple);
}

/** Test the complete byte-identical batch before asking Git to lock and update the live index. */
export function checkIndexBatch(
  context: GitContext,
  index: string,
  input: Buffer
): string | undefined {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migrate-index-check-'));
  try {
    const temporary = path.join(directory, 'index');
    try {
      fs.copyFileSync(index, temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const scratch: GitContext = {
      ...context,
      env: { ...context.env, GIT_INDEX_FILE: temporary, LC_ALL: 'C' },
    };
    const list = () => gitIndex(scratch, ['ls-files', '--stage', '-z', '--full-name', '--']);
    const before = list();
    // A split index can read its existing shared base from this worktree's Git directory.
    // Disabling split writes keeps the scratch validation from creating another shared base.
    const checked = runGit(
      scratch.top,
      ['-c', 'core.sparseCheckout=false', '-c', 'core.splitIndex=false', ...INDEX_INFO_ARGS],
      scratch.env,
      input
    );
    const skipped = checked.stderr.split('\n').find((line) => line.startsWith('Ignoring path'));
    if (skipped) return `Git skipped a path in the proposed index batch (${skipped.trim()})`;
    if (checked.status !== 0)
      return `Git could not validate the proposed index batch (${checked.stderr.trim().split('\n')[0] || `exit ${checked.status}`})`;
    const unexpected = unexpectedPath(input, before, list());
    if (unexpected !== undefined)
      return `Git's validation did not produce the required index state for ${JSON.stringify(Buffer.from(unexpected, 'latin1').toString('utf8'))}`;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
