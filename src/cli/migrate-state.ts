// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The durable files a move leaves: each phase flushed before its rename, and the marker naming the
// ABOUTME: follow-ups a committed move still owes, which a retry runs whenever the marker exists (s109-m01).
import fs from 'fs';
import path from 'path';
import { LEGACY } from '../intelligence/legacy-compat';
import type { AncestorTwinEvidence } from './migrate-twins';

export const PENDING = '.rbook-migration-pending.json';
export const JOURNAL = '.rbook-migration.json';
export const LOCK = '.rbook-migration.lock';

export interface Journal {
  readonly pid: number;
  readonly source: string;
  readonly destination: string;
  readonly originalIgnore: string | null;
  /** s109-m01: its bytes, base64, so rollback restores them exactly. */
  readonly originalIgnoreBytes?: string;
  /** s109-m01: false when the record's .gitignore is a link, which migrate does not write through. */
  readonly ignoreEdited?: boolean;
  readonly ignoreMode: number;
  /**
   * s114-m06: the sha256 of the bytes migrate wrote to the record's .gitignore. Rollback puts the old
   * bytes back only while the file still holds these, so an edit made during the move is kept; a
   * journal without it (4.15.0 and older) is restored as before.
   */
  readonly writtenIgnoreSha256?: string;
  readonly addedIgnoreRules?: readonly string[];
  readonly ancestorTwins?: readonly AncestorTwinEvidence[];
  readonly backup: string;
  readonly journalMode: string;
  /** s109-m01: the old folder's spelling on disk, which the git index step looks for. */
  readonly folder?: string;
  readonly steps?: string[];
  phase: 'prepared' | 'folder' | 'database' | 'committed';
}

export function validateJournal(journal: Journal, file: string): void {
  const {
    phase,
    journalMode,
    originalIgnore,
    originalIgnoreBytes,
    ignoreEdited,
    ignoreMode,
    writtenIgnoreSha256,
    addedIgnoreRules,
    steps,
  } = journal;
  if (
    !['prepared', 'folder', 'database', 'committed'].includes(phase) ||
    typeof journalMode !== 'string' ||
    (originalIgnore !== null && typeof originalIgnore !== 'string') ||
    (originalIgnoreBytes !== undefined &&
      (originalIgnore === null ||
        typeof originalIgnoreBytes !== 'string' ||
        Buffer.from(originalIgnoreBytes, 'base64').toString('base64') !== originalIgnoreBytes)) ||
    (ignoreEdited !== undefined && typeof ignoreEdited !== 'boolean') ||
    !Number.isInteger(ignoreMode) ||
    ignoreMode < 0 ||
    ignoreMode > 0o7777 ||
    (writtenIgnoreSha256 !== undefined &&
      (typeof writtenIgnoreSha256 !== 'string' ||
        writtenIgnoreSha256.length !== 64 ||
        !/^[a-f0-9]{64}$/.test(writtenIgnoreSha256))) ||
    (steps !== undefined && (!isStringList(steps) || steps.length === 0)) ||
    (addedIgnoreRules !== undefined && !isStringList(addedIgnoreRules))
  )
    throw new Error(`Invalid migration journal at ${file}; no files were changed.`);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** The journal establishes the primary owner. An additional live guard owner also blocks recovery. */
export function migrationOwnersAreDead(primary: unknown, guard: unknown): boolean {
  return (
    isOwnerPid(primary) &&
    ownerIsDead(primary) &&
    (!isOwnerPid(guard) || guard === primary || ownerIsDead(guard))
  );
}

function isOwnerPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid >= 1 && pid <= 2147483647;
}

function ownerIsDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** s114-m06: the points of the check where a test stops or kills the move, in their order. */
export type CheckPoint =
  | 'before'
  | 'between renames'
  | 'renamed'
  | 'store back'
  | 'folder back'
  | 'prepared';

/**
 * Test-only seams: s108-m05's between a move's final open-file check and its first rename, and
 * s109-m01's before that final check and before rollback puts the store back in its journal mode.
 * s114-m06's at each point of the check: B taken, between the renames, both renamed (before A), the
 * store renamed back, the folder renamed back, and phase prepared written.
 */
export const cutoverSeams = {
  beforeFinalCheck: (): void => undefined,
  beforeRename: (): void => undefined,
  beforeRollbackVerify: (): void => undefined,
  atCheck: (_point: CheckPoint): void => undefined,
};

export function release(root: string): void {
  // A journal write that failed leaves its temporary file (build critic A, note 10).
  fs.rmSync(path.join(root, `${JOURNAL}.tmp`), { force: true });
  fs.rmSync(path.join(root, JOURNAL), { force: true });
  fs.rmSync(path.join(root, LOCK), { recursive: true, force: true });
}

/** Fixed, guard-owned path so a killed replacement can be safely retried by another process. */
export const recordIgnoreTemporary = (root: string): string =>
  path.join(root, LOCK, 'record-ignore.tmp');

function openGuardTemporary(temporary: string, mode: number): number {
  const directory = path.dirname(temporary);
  const guard = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!guard?.isDirectory() || (process.getuid && guard.uid !== process.getuid()))
    throw new Error(`Unexpected migration guard at ${directory}; inspect it before retrying.`);
  const prior = fs.lstatSync(temporary, { throwIfNoEntry: false });
  if (prior) {
    if (!prior.isFile() || prior.nlink !== 1 || (process.getuid && prior.uid !== process.getuid()))
      throw new Error(
        `Unexpected recovery temporary file at ${temporary}; inspect it before retrying.`
      );
    fs.unlinkSync(temporary);
  }
  return fs.openSync(temporary, 'wx', mode);
}

/**
 * s114-m06 (the build critic A, round 2): a file replaced whole through a synced temporary file renamed
 * over it, so a full disk or a kill leaves its old bytes or its new ones, never a cut file that
 * rollback would take for someone's edit. The temporary file goes when the write fails.
 */
export function replaceWhole(file: string, data: Buffer, mode: number, temporary: string): void {
  const fd = openGuardTemporary(temporary, mode);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** Flush each phase before its rename, so recovery sees an intent even after a process crash. */
export function writeMigrationState(file: string, data: unknown, guardedTemporary?: string): void {
  const temporary = guardedTemporary ?? `${file}.tmp`;
  const fd = guardedTemporary
    ? openGuardTemporary(temporary, 0o600)
    : fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, file);
  const parent = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(parent);
  } finally {
    fs.closeSync(parent);
  }
}

/** s109-m01: what a moved record still owes; a retry runs every step while the marker exists. */
export interface PendingMarker {
  readonly backup?: string;
  readonly remaining: string;
  readonly steps?: readonly string[];
  readonly folder?: string;
}

export function readPending(root: string): PendingMarker | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, PENDING), 'utf8')) as PendingMarker;
  } catch {
    return null;
  }
}

/** Writes the marker, keeping what an earlier write said that this one does not. */
export function writePending(root: string, update: Partial<PendingMarker>): void {
  writeMigrationState(path.join(root, PENDING), { ...(readPending(root) ?? {}), ...update });
}

export const followUps = (steps: readonly string[]) =>
  steps.length > 1 ? `${steps.slice(0, -1).join(', ')} and ${steps[steps.length - 1]}` : steps[0];

/** The marker a committed move leaves; it names the git step whenever one may be owed. */
export function pendingAfterCommit(journal: {
  readonly backup: string;
  readonly steps?: readonly string[];
  readonly folder?: string;
}): PendingMarker {
  const steps = journal.steps ?? ['the git index', 'documents', 'registration'];
  return {
    backup: journal.backup,
    remaining: followUps(steps),
    steps,
    folder: journal.folder ?? LEGACY.recordDirectory,
  };
}
