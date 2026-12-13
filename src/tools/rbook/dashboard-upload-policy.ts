// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Bind a Dashboard upload to one live store through backup, authentication and dispatch.
// ABOUTME: Only verified absence of both the local marker and the writer's guard permits inheritance.

import * as fs from 'fs';
import * as path from 'path';
import type { RbookToolError } from './types';
import { resolveRecordPaths } from '../../intelligence/legacy-compat';

export const UPLOAD_MARKER = 'dashboard-uploads.off';
export const UPLOAD_GUARD = 'dashboard-uploads.lock';
export const UPLOAD_OFF_BYTES = 'Reasonbook dashboard uploads off\n';

export class UploadPolicyError extends Error {
  readonly code: 'PROJECT_UPLOAD_OFF' | 'UPLOAD_POLICY_UNAVAILABLE';
  readonly suggestion: string;

  get advice(): string {
    const state =
      this.code === 'PROJECT_UPLOAD_OFF'
        ? this.message
        : 'Further whole-record uploads are withheld because the project setting could not be verified.';
    return `${state} ${this.suggestion}`;
  }

  constructor(fault?: string) {
    super(
      fault
        ? `Dashboard upload withheld. ${fault}`
        : 'Whole-record Dashboard uploads are off for this project.'
    );
    this.code = fault ? 'UPLOAD_POLICY_UNAVAILABLE' : 'PROJECT_UPLOAD_OFF';
    this.suggestion = fault
      ? 'Have the owner stop uploaders and inspect the record folder, permissions and upload setting. Preserve unexpected files.'
      : 'Leave the setting in place unless the owner explicitly chooses to allow the entire record to upload, including work done while off.';
  }
}

export interface UploadSource {
  /** Keep the original path to detect a directory alias changing targets. */
  readonly projectRoot: string;
  readonly dbPath: string;
  readonly directoryId: string;
  readonly fileId: string;
}

function identity(stat: fs.BigIntStats): string {
  return `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`;
}

function entry(file: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function readUploadSource(projectRoot: string): UploadSource {
  const root = path.resolve(projectRoot);
  if (
    entry(path.join(root, '.rbook-migration.json')) ||
    entry(path.join(root, '.rbook-migration.lock'))
  )
    throw new UploadPolicyError('The record is being migrated or needs recovery.');
  const layout = resolveRecordPaths(root);
  // The compatibility resolver uses existsSync, which cannot distinguish a broken link from absence.
  if (layout.legacy && entry(path.join(root, 'rbook')))
    throw new UploadPolicyError('Cannot verify the current record folder.');
  // Only the root itself can be an alias. An inner link could hide migration guards at the owner.
  if (!entry(layout.directory)?.isDirectory() || !entry(path.dirname(layout.dbPath))?.isDirectory())
    throw new UploadPolicyError(
      'Expected real record and database folders under the project root.'
    );
  const directory = fs.realpathSync.native(path.dirname(layout.dbPath));
  const parent = entry(directory);
  if (!parent?.isDirectory()) throw new UploadPolicyError('Cannot verify the database folder.');
  const dbPath = path.join(directory, path.basename(layout.dbPath));
  const db = entry(dbPath);
  if (!db?.isFile() || db.nlink !== 1n)
    throw new UploadPolicyError('Expected a regular live database file with a single link.');
  return { projectRoot: root, dbPath, directoryId: identity(parent), fileId: identity(db) };
}

function checkLive(source: UploadSource, expected: UploadSource): void {
  if (
    source.dbPath !== expected.dbPath ||
    source.directoryId !== expected.directoryId ||
    source.fileId !== expected.fileId
  )
    throw new UploadPolicyError('The original database or its folder changed.');
}

/** The setter must verify the marker while holding its own guard. Uploads use requireUploadSource. */
export function readUploadMarker(file: string): fs.BigIntStats | undefined {
  const marker = entry(file);
  if (!marker) return undefined;
  if (
    !marker.isFile() ||
    marker.nlink !== 1n ||
    marker.size !== BigInt(Buffer.byteLength(UPLOAD_OFF_BYTES))
  )
    throw new UploadPolicyError('Unexpected dashboard-uploads.off file.');
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  try {
    const buffer = Buffer.alloc(UPLOAD_OFF_BYTES.length + 1);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (
      identity(opened) !== identity(marker) ||
      opened.nlink !== 1n ||
      fs.readSync(fd, buffer, 0, buffer.length, 0) !== UPLOAD_OFF_BYTES.length ||
      !buffer.subarray(0, -1).equals(Buffer.from(UPLOAD_OFF_BYTES))
    )
      throw new UploadPolicyError('Could not verify dashboard-uploads.off.');
    const after = entry(file);
    if (
      !after ||
      identity(after) !== identity(marker) ||
      after.nlink !== 1n ||
      after.size !== marker.size
    )
      throw new UploadPolicyError('The upload setting changed while reading it.');
    return marker;
  } finally {
    fs.closeSync(fd);
  }
}

function checkGuard(folder: string): void {
  if (entry(path.join(folder, UPLOAD_GUARD)))
    throw new UploadPolicyError(
      'An upload setting change is in progress or needs recovery (dashboard-uploads.lock).'
    );
}

export function readUploadSetting(projectRoot: string, expected?: UploadSource) {
  try {
    const source = readUploadSource(projectRoot);
    if (expected) {
      checkLive(source, expected);
      if (expected.projectRoot !== source.projectRoot)
        checkLive(readUploadSource(expected.projectRoot), expected);
    }
    const folder = path.dirname(source.dbPath);
    checkGuard(folder);
    const marker = readUploadMarker(path.join(folder, UPLOAD_MARKER));
    checkLive(readUploadSource(projectRoot), source);
    checkGuard(folder);
    return { source: expected ?? source, marker };
  } catch (error) {
    if (error instanceof UploadPolicyError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new UploadPolicyError(
      `Cannot verify the live database and upload setting (${code ?? 'read failure'}).`
    );
  }
}

export function requireUploadSource(projectRoot: string, expected?: UploadSource): UploadSource {
  const { source, marker } = readUploadSetting(projectRoot, expected);
  if (marker) throw new UploadPolicyError();
  return source;
}

/** Recheck at presentation time. An admitted request may finish after the person opts out. */
export function uploadPolicyRefusal(
  projectRoot: string,
  source?: UploadSource
): UploadPolicyError | undefined {
  try {
    requireUploadSource(projectRoot, source);
    return undefined;
  } catch (error) {
    if (error instanceof UploadPolicyError) return error;
    throw error;
  }
}

/** A response can contain a now-obsolete remote remedy. Keep that text only in history. */
export function uploadErrorDetail(
  source: UploadSource,
  error: RbookToolError | undefined,
  fallback: string
): string {
  const refusal = uploadPolicyRefusal(source.projectRoot, source);
  if (!refusal) return error?.message ?? fallback;
  const state = error?.currentState;
  const status = typeof state === 'object' ? state?.httpStatus : undefined;
  return `${fallback}${typeof status === 'number' ? ` (HTTP ${status})` : ''}. ${refusal.message}`;
}

// A completed request still needs its facts recorded when off races its response.
// Never follow a stale alias for that bookkeeping.
export function assertUploadIdentity(source: UploadSource, dbPath?: string): void {
  checkLive(readUploadSource(source.projectRoot), source);
  if (dbPath !== undefined) checkSelectedPath(source, dbPath);
}

/** Synchronous by design. No await may separate the last check from fetch. */
export function assertUploadSource(source: UploadSource, dbPath?: string): void {
  if (!source) throw new UploadPolicyError('Upload requires the original live database.');
  if (dbPath !== undefined) checkSelectedPath(source, dbPath);
  requireUploadSource(source.projectRoot, source);
}

function checkSelectedPath(source: UploadSource, dbPath: string): void {
  let actual: string;
  try {
    actual = path.join(fs.realpathSync.native(path.dirname(dbPath)), path.basename(dbPath));
  } catch {
    throw new UploadPolicyError('Cannot locate the database selected for upload.');
  }
  if (actual !== source.dbPath)
    throw new UploadPolicyError('The selected database is not the original live store.');
}
