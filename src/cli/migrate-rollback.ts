// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Rolls an interrupted or refused move back by its journal, never overwriting another writer, and lets a
// ABOUTME: crashed owner's guard go; a move that renamed nothing needs no open-file check to release it (#913).
import fs from 'fs';
import path from 'path';
import { LEGACY } from '../intelligence/legacy-compat';
import { acquireMigrationExclusion, migrationRootIdentity } from './migrate-exclusion';
import { assertNoOpenFiles } from './migrate-guard';
import {
  cutoverSeams,
  JOURNAL,
  LOCK,
  migrationOwnersAreDead,
  pendingAfterCommit,
  PENDING,
  readPending,
  recordIgnoreTemporary,
  release,
  replaceWhole,
  validateJournal,
  writeMigrationState,
  type Journal,
} from './migrate-state';
import { gitSees } from './migrate-git';
import { inspectIgnore, keptIgnoreNote } from './migrate-recovery-ignore';
import type { AncestorTwinEvidence } from './migrate-twins';
import { restoreWal, verify } from './migrate-wal';

export interface RecoveryEvidence {
  backupRelative?: string;
  recordFolder?: string;
  recordPath?: string;
  keptRecordIgnore?: boolean;
  addedIgnoreRules?: readonly string[];
  ancestorTwins?: readonly AncestorTwinEvidence[];
  legacyRecordTemps?: readonly string[];
}

const entryAt = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

function regularStore(file: string): boolean {
  const entry = entryAt(file);
  if (entry && (!entry.isFile() || entry.nlink !== 1))
    throw new Error(`Unexpected database at ${file}; inspect it before retrying.`);
  return entry !== undefined;
}

/** The trial move and journal recovery observe both targets before touching either. */
export function renameRecordBack(
  source: string,
  current: string,
  renameStore: boolean,
  refuseTarget: (file: string, kind: 'folder' | 'database') => never
): void {
  const db = path.join(current, 'db');
  const oldFile = path.join(db, LEGACY.databaseFile);
  const newFile = path.join(db, 'rbook.sqlite');
  const checkFolder = () => {
    if (current !== source && entryAt(source)) refuseTarget(source, 'folder');
  };
  const checkDatabase = () => {
    for (const suffix of ['-wal', '-shm', '-journal', '']) {
      const target = oldFile + suffix;
      if (entryAt(target)) refuseTarget(target, 'database');
    }
  };
  checkFolder();
  if (!entryAt(current)?.isDirectory() || !entryAt(db)?.isDirectory())
    throw new Error(`Unexpected record path at ${current} or ${db}; inspect it before retrying.`);
  if (renameStore) {
    checkDatabase();
    if (!regularStore(newFile)) throw new Error(`The record database is missing at ${newFile}.`);
    checkDatabase();
    fs.renameSync(newFile, oldFile);
    if (current !== source) cutoverSeams.atCheck('store back');
  }
  if (current !== source) {
    checkFolder();
    fs.renameSync(current, source);
    cutoverSeams.atCheck('folder back');
  }
}

function rollbackFolder(journal: Journal): string {
  return path.join(path.dirname(journal.source), journal.folder ?? LEGACY.recordDirectory);
}

export function rollback(
  root: string,
  journal: Journal,
  /** Where the note naming a .gitignore left as it was changed goes; the returned notes otherwise. */
  kept?: string[]
): string[] {
  const { destination } = journal;
  const source = rollbackFolder(journal);
  const sourceEntry = entryAt(source);
  const destinationEntry = entryAt(destination);
  const refusal = (message: string): never => {
    throw new Error(`${message} Retained ${path.join(root, JOURNAL)} and the migration guard.`);
  };
  if (sourceEntry && destinationEntry)
    refusal(`Recovery cannot overwrite ${source} or ${destination}; both exist.`);
  const [current, directory] = destinationEntry
    ? [destination, destinationEntry]
    : [source, sourceEntry];
  const db = path.join(current, 'db');
  if (!directory?.isDirectory() || !entryAt(db)?.isDirectory())
    refusal(`Unexpected or missing record path at ${current} or ${db}.`);
  const oldFile = path.join(db, LEGACY.databaseFile);
  const newFile = path.join(db, 'rbook.sqlite');
  // A move whose phase and names say nothing was renamed wrote no row (#913). A late opener of
  // that store must not keep the guard merely because it keeps the store out of WAL.
  const unmoved = current === source && journal.phase === 'prepared' && !entryAt(newFile);
  if (!unmoved) assertNoOpenFiles(current);
  const renameStore = regularStore(newFile);
  if (!renameStore && !regularStore(oldFile))
    refusal(`The record database is missing at ${oldFile} and ${newFile}.`);
  renameRecordBack(source, current, renameStore, (file, kind) =>
    refusal(
      kind === 'folder'
        ? `Recovery will not overwrite ${file}; it appeared before the folder rename. The record is at ${current}.`
        : `Recovery will not overwrite or apply ${file}; the record database is at ${newFile}.`
    )
  );
  const ignore = path.join(source, '.gitignore');
  const changed: string[] = [];
  const edit = inspectIgnore(ignore, journal);
  if (edit?.state === 'changed') (kept ?? changed).push(keptIgnoreNote(ignore, journal));
  if (edit?.state === 'restore') {
    if (edit.before === null) fs.unlinkSync(ignore);
    // A cut restore leaves migrate's edit intact and the temporary bytes under the guard.
    else replaceWhole(ignore, edit.before, journal.ignoreMode, recordIgnoreTemporary(root));
  }
  cutoverSeams.beforeRollbackVerify();
  const store = path.join(source, 'db', LEGACY.databaseFile);
  // s109-m01: a store another program keeps in rollback-journal mode no longer keeps the guard.
  // When nothing moved, the mover wrote no row (it switched the mode and copied the store into its
  // backup), so only the mode is put back: an integrity check a late writer's lock outlasts would
  // keep the guard (build critic A, B1).
  const notes = unmoved
    ? journal.journalMode === 'wal'
      ? restoreWal(store)
      : []
    : verify(store, journal.journalMode);
  release(root);
  return [...changed, ...notes];
}

/**
 * A crashed owner is recovered first; a living owner is never interrupted. s109-m01: what recovery
 * could not do, such as putting the store back in WAL, joins notes.
 */
export function recoverMigration(
  root: string,
  coordinated = false,
  notes: string[] = [],
  /** What it found but did not fail at, such as a backup git can see. */
  info: string[] = notes,
  /** s114-m06: a record .gitignore it left because it changed during the move; said even when the retry moves. */
  kept: string[] = notes,
  evidence?: RecoveryEvidence
): boolean {
  const release = coordinated ? () => {} : acquireMigrationExclusion(root);
  try {
    return recoverOwnedMigration(root, notes, info, kept, evidence);
  } finally {
    release();
  }
}

/**
 * s108-m05: the journal's folders sit in this root by device and inode, so a move begun through one
 * spelling of the folder recovers through any other (E5 F12), as the coordinator matches them.
 */
function namesRoot(journal: Journal, root: string): boolean {
  if (typeof journal.source !== 'string' || typeof journal.destination !== 'string') return false;
  const parent = path.dirname(journal.source);
  if (
    !path.isAbsolute(journal.source) ||
    path.basename(journal.source) !== LEGACY.recordDirectory ||
    journal.destination !== path.join(parent, 'rbook')
  )
    return false;
  try {
    return migrationRootIdentity(parent) === migrationRootIdentity(root);
  } catch {
    return false;
  }
}

function recoveryBackupRelative(journal: Journal, root: string): string {
  const { folder, backup } = journal;
  const fail = () =>
    new Error(`Invalid recovery paths in ${path.join(root, JOURNAL)}; no files were changed.`);
  if (
    !namesRoot(journal, root) ||
    (folder !== undefined &&
      (typeof folder !== 'string' || folder.length !== 4 || !/^[cC][mM][oO][sS]$/.test(folder))) ||
    typeof backup !== 'string'
  )
    throw fail();
  const relative = path.join('db', 'snapshots', path.basename(backup));
  if (!backup.endsWith('.sqlite') || backup !== path.join(journal.destination, relative))
    throw fail();
  return relative;
}

function observeRecovery(
  root: string,
  journal: Journal,
  backupRelative: string,
  info: string[],
  evidence?: RecoveryEvidence
): void {
  const source = rollbackFolder(journal);
  const destination = journal.destination;
  const candidates = (
    ['prepared', 'folder'].includes(journal.phase) ? [source, destination] : [destination, source]
  ).filter((dir) => entryAt(dir)?.isDirectory() && entryAt(path.join(dir, 'db'))?.isDirectory());
  const backupExists = (dir: string) =>
    entryAt(path.join(dir, path.dirname(backupRelative)))?.isDirectory() &&
    entryAt(path.join(dir, backupRelative))?.isFile();
  const withBackup = candidates.find(backupExists);
  const recordPath =
    withBackup ??
    candidates.find((dir) =>
      [LEGACY.databaseFile, 'rbook.sqlite'].some((file) =>
        entryAt(path.join(dir, 'db', file))?.isFile()
      )
    );
  if (!recordPath) return;
  if (evidence) {
    evidence.recordPath = recordPath;
    if (inspectIgnore(path.join(recordPath, '.gitignore'), journal)?.state === 'changed')
      evidence.keptRecordIgnore = true;
  } else if (withBackup) {
    const backup = path.join(withBackup, backupRelative);
    info.push(
      `The interrupted move left a backup, ${backup}; it may be deleted once the record has moved.${
        gitSees(root, backup)
          ? ' Git can see it. Delete it or ignore db/snapshots/ before using git add -A.'
          : ''
      }`
    );
  }
  const residue = fs
    .readdirSync(recordPath)
    .filter((name) => name.endsWith('.tmp') && /^\.gitignore\.rbook-[1-9][0-9]*\.tmp$/.test(name));
  if (evidence) evidence.legacyRecordTemps = residue;
  else
    for (const name of residue)
      info.push(
        `An older migration may have left ${path.join(recordPath, name)}. Inspect it before removing it.`
      );
}

function recoverOwnedMigration(
  root: string,
  notes: string[],
  info: string[],
  kept: string[],
  evidence?: RecoveryEvidence
): boolean {
  const file = path.join(root, JOURNAL);
  const lock = path.join(root, LOCK);
  const journalEntry = entryAt(file);
  const guardEntry = entryAt(lock);
  if (!journalEntry && !guardEntry) return false;
  if (!guardEntry?.isDirectory() || (process.getuid && guardEntry.uid !== process.getuid()))
    throw new Error(`Migration guard at ${lock} is missing or unexpected; no files were changed.`);
  if (journalEntry && (!journalEntry.isFile() || journalEntry.nlink !== 1))
    throw new Error(`Migration journal at ${file} is unexpected; no files were changed.`);
  let owner: Journal | undefined;
  if (journalEntry) {
    try {
      owner = JSON.parse(fs.readFileSync(file, 'utf8')) as Journal;
    } catch {
      throw new Error(`Migration journal at ${file} could not be read; no files were changed.`);
    }
  }
  const ownerFile = path.join(lock, 'owner.json');
  // A malformed adjacent owner does not invalidate a readable journal. A verifiably separate
  // live owner does: neither process's record can establish that the guard is safe to release.
  let guardOwner: { pid?: number; journalMode?: string } | null = null;
  try {
    if (entryAt(ownerFile)?.isFile()) guardOwner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  } catch {
    guardOwner = null;
  }
  const guardPid = guardOwner?.pid;
  const pid = journalEntry ? owner?.pid : guardPid;
  if (!migrationOwnersAreDead(pid, guardPid))
    throw new Error(
      `Migration guard at ${lock} has a live or unknown owner; no files were changed.`
    );
  if (owner) {
    const relative = recoveryBackupRelative(owner, root);
    validateJournal(owner, file);
    // Recovery works through this call's spelling of the folders the journal named.
    const journal: Journal = {
      ...owner,
      source: path.join(root, LEGACY.recordDirectory),
      destination: path.join(root, 'rbook'),
      backup: path.join(root, 'rbook', relative),
    };
    if (evidence) {
      evidence.recordFolder = path.basename(rollbackFolder(journal));
      evidence.backupRelative = relative;
      evidence.addedIgnoreRules = journal.addedIgnoreRules;
      evidence.ancestorTwins = journal.ancestorTwins;
    }
    try {
      if (journal.phase === 'committed') recoverCommitted(root, lock, journal, notes);
      else {
        const before = kept.length;
        notes.push(...rollback(root, journal, kept));
        if (evidence && kept.length > before) evidence.keptRecordIgnore = true;
      }
    } finally {
      try {
        observeRecovery(root, journal, relative, info, evidence);
      } catch (error) {
        info.push(
          `Could not inspect the surviving recovery files in ${root}: ${(error as Error).message}`
        );
      }
    }
  } else {
    // s109-m01: a move that died after the switch from WAL and before its journal (during the
    // backup, say) wrote the store's mode beside its pid, so the store goes back to WAL here (build
    // critic A, note 3); nothing was renamed, so no open-file check stands in the way.
    const store = path.join(root, LEGACY.recordDirectory, 'db', LEGACY.databaseFile);
    if (
      guardOwner?.journalMode === 'wal' &&
      entryAt(path.join(root, LEGACY.recordDirectory))?.isDirectory() &&
      entryAt(path.dirname(store))?.isDirectory() &&
      regularStore(store)
    )
      notes.push(...restoreWal(store));
    release(root);
  }
  return true;
}

function recoverCommitted(root: string, lock: string, journal: Journal, notes: string[]): void {
  const pending = path.join(root, PENDING);
  const marker = entryAt(pending);
  if (
    marker &&
    (!marker.isFile() || marker.nlink !== 1 || typeof readPending(root)?.remaining !== 'string')
  )
    throw new Error(`Unexpected pending marker at ${pending}; the migration guard was retained.`);
  const db = path.join(journal.destination, 'db');
  const moved = path.join(db, 'rbook.sqlite');
  if (
    !entryAt(journal.destination)?.isDirectory() ||
    !entryAt(db)?.isDirectory() ||
    !regularStore(moved)
  )
    throw new Error(
      `The committed record could not be verified at ${moved}; the migration guard was retained.`
    );
  notes.push(...verify(moved, journal.journalMode));
  if (!marker)
    writeMigrationState(pending, pendingAfterCommit(journal), path.join(lock, 'pending.tmp'));
  release(root);
}
