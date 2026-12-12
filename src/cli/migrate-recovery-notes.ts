// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reports an interrupted migration's surviving paths after the retry settles.
// ABOUTME: Keeps original backup and ignore evidence alongside the retry's own outcome.
import fs from 'fs';
import path from 'path';
import { gitSees } from './migrate-git';
import type { RecoveryEvidence } from './migrate-rollback';
import { interruptedTwinNotes, shown } from './migrate-twins';

export function recoveryNotes(
  root: string,
  env: NodeJS.ProcessEnv,
  evidence: RecoveryEvidence,
  current: string | undefined,
  refused: boolean
): string[] {
  const { backupRelative, recordPath, recordFolder, keptRecordIgnore, addedIgnoreRules } = evidence;
  if (!recordFolder) return [];
  const notes: string[] = [];
  const inspect = (file: string): fs.Stats | undefined => {
    try {
      return fs.lstatSync(file, { throwIfNoEntry: false });
    } catch (error) {
      notes.push(
        `Could not verify the interrupted move's evidence at ${file}: ${(error as Error).message}`
      );
      return undefined;
    }
  };
  const records = new Set([
    current,
    recordPath,
    path.join(root, 'rbook'),
    path.join(root, recordFolder),
  ]);
  let record = current ?? recordPath;
  if (backupRelative) {
    for (const folder of records) {
      if (!folder || !inspect(folder)?.isDirectory()) continue;
      const database = path.join(folder, 'db');
      if (
        !inspect(database)?.isDirectory() ||
        !inspect(path.join(database, 'snapshots'))?.isDirectory()
      )
        continue;
      const backup = path.join(folder, backupRelative);
      if (!inspect(backup)?.isFile()) continue;
      const warning = gitSees(root, backup, env)
        ? ' git can see it, so git add -A would commit a copy of the record: delete it, or ignore db/snapshots/, before you commit.'
        : '';
      notes.push(
        `The interrupted move left a backup, ${backup}; it may be deleted once the record has moved.${warning}`
      );
      record = folder;
      break;
    }
  }
  if (record && inspect(record)?.isDirectory()) {
    const ignore = path.join(record, '.gitignore');
    if (keptRecordIgnore && inspect(ignore)) {
      const rules = addedIgnoreRules?.length
        ? ` The interrupted run had added ${addedIgnoreRules.map(shown).join(', ')}.`
        : '';
      notes.push(
        `${ignore} changed during the move, so recovery preserved the owner's edits.${rules}`
      );
    }
    for (const name of evidence.legacyRecordTemps ?? []) {
      const temporary = path.join(record, name);
      if (inspect(temporary))
        notes.push(`Recovery left the older temporary entry ${temporary} in place.`);
    }
  }
  if (refused) notes.push(...interruptedTwinNotes(root, env, recordFolder, evidence.ancestorTwins));
  return notes;
}
