// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Compares legacy and current migration ignore edits with the surviving record rules.
// ABOUTME: Recovery changes only its own edit and preserves owner changes and the original mode.
import { createHash } from 'crypto';
import fs from 'fs';
import { LEGACY } from '../intelligence/legacy-compat';
import type { Journal } from './migrate-state';

/**
 * Before a digest was recorded, releases 4.9–4.10 rewrote all matching rules in UTF-8.
 * Releases 4.11–4.15 retained negations and preserved raw bytes, with an optional snapshots rule.
 * Only the resulting complete byte strings identify an old migration's edit.
 */
function isLegacyIgnoreEdit(original: Buffer | null, current: Buffer): boolean {
  const oldRule = `db/${LEGACY.databaseFile}`;
  const expanded = 'db/*.sqlite';
  const suffix =
    'db/*.sqlite\ndb/*.sqlite-wal\ndb/*.sqlite-shm\ndb/snapshots/pre-migrate-*.sqlite\n';
  const append = (text: string) => text + (text && !text.endsWith('\n') ? '\n' : '') + suffix;
  const utf8 = (original?.toString('utf8') ?? '').split(oldRule).join(expanded);
  const latin1 = (original?.toString('latin1') ?? '')
    .split('\n')
    .map((line) => (line.startsWith('!') ? line : line.split(oldRule).join(expanded)))
    .join('\n');
  return (
    current.equals(Buffer.from(append(utf8))) ||
    current.equals(Buffer.from(append(latin1), 'latin1')) ||
    current.equals(Buffer.from(append(latin1) + 'db/snapshots/\n', 'latin1'))
  );
}

export function inspectIgnore(
  file: string,
  journal: Journal
): { before: Buffer | null; state: 'original' | 'restore' | 'changed' } | null {
  if (journal.ignoreEdited === false) return null;
  const before =
    journal.originalIgnore === null
      ? null
      : journal.originalIgnoreBytes === undefined
        ? Buffer.from(journal.originalIgnore)
        : Buffer.from(journal.originalIgnoreBytes, 'base64');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  // Put a missing file back, since leaving it gone could expose the store to Git.
  if (!stat) return { before, state: before === null ? 'original' : 'restore' };
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== journal.ignoreMode)
    return { before, state: 'changed' };
  const now = fs.readFileSync(file);
  if (before?.equals(now)) return { before, state: 'original' };
  const ours =
    journal.writtenIgnoreSha256 === undefined
      ? isLegacyIgnoreEdit(before, now)
      : createHash('sha256').update(now).digest('hex') === journal.writtenIgnoreSha256;
  return { before, state: ours ? 'restore' : 'changed' };
}

export function keptIgnoreNote(file: string, journal: Journal): string {
  return `${file} changed during the move, so migrate left it as it is.${
    journal.addedIgnoreRules?.length
      ? ` Review the store and backup lines migrate added (${journal.addedIgnoreRules.join(', ')}) if the record stays in this folder.`
      : ' Review any store and backup rules there before committing if the record stays in this folder.'
  }`;
}
