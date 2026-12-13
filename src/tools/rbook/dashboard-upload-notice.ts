// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Read dashboard upload notices without registry migration or the MCP server's import graph.
// ABOUTME: The live project setting controls which registry history and recovery advice can appear.

import Database from 'better-sqlite3';
import {
  boundUploadError,
  normalizeUploadState,
  type StoredUploadState,
} from '../../intelligence/project-upload-reader';
import { existsSync, lstatSync } from 'fs';
import * as path from 'path';
import { resolveConfigDirectory, resolveRecordPaths } from '../../intelligence/legacy-compat';
import { isSameDirectory } from '../../intelligence/resolution-policy';
import { uploadPolicyRefusal, type UploadPolicyError } from './dashboard-upload-policy';
import { plainSqliteFile, sqliteFileSet } from './store-key';
import {
  legacyUploadPause,
  uploadLeaseIsLive,
  type UploadState,
} from '../../intelligence/project-upload-state';

export interface UploadNoticeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: number;
  readonly sessionStart?: boolean;
  readonly attentionOnly?: boolean;
}

export interface UploadNotice {
  readonly state: UploadState | null;
  readonly text: string;
}

const FIELDS: Readonly<Record<keyof UploadState, string>> = {
  firstOwedAt: 'upload_first_owed_at',
  latestWriteAt: 'upload_latest_write_at',
  generation: 'upload_generation',
  explicitGeneration: 'upload_explicit_generation',
  leaseToken: 'upload_lease_token',
  leaseHolder: 'upload_lease_holder',
  leaseExpiresAt: 'upload_lease_expires_at',
  lastAttemptAt: 'upload_last_attempt_at',
  lastOutcome: 'upload_last_outcome',
  lastError: 'upload_last_error',
  lastSyncedAt: 'last_synced_at',
  blocked: 'upload_blocked',
  pauseReason: 'upload_pause_reason',
  pausedAt: 'upload_paused_at',
  nextCheckAt: 'upload_next_check_at',
  authFirstFailedAt: 'upload_auth_first_failed_at',
  failureCount: 'upload_failure_count',
  nextAttemptAt: 'upload_next_attempt_at',
};

const instant = (value: number | null | undefined): string =>
  value == null ? 'unknown' : new Date(value).toISOString();

/** The policy is independent of the registry. A pristine project has no history to report. */
export function formatUploadNotice(
  state: UploadState | null,
  now = Date.now(),
  refusal?: UploadPolicyError,
  compact = false
): string {
  const policy = !refusal
    ? 'project uploads inherit'
    : refusal.code === 'PROJECT_UPLOAD_OFF'
      ? 'project uploads off'
      : `project upload policy unavailable. ${refusal.message.slice(0, 160).replace(/\.$/, '')}`;
  let text = `Dashboard upload: ${policy}`;
  if (
    !state ||
    (state.lastSyncedAt === null &&
      state.lastAttemptAt === null &&
      state.firstOwedAt === null &&
      state.lastOutcome === null &&
      state.lastError === null &&
      !state.blocked)
  )
    return `${text}.`;
  text += `; last success ${state.lastSyncedAt == null ? 'never' : instant(state.lastSyncedAt)}`;
  if (uploadLeaseIsLive(state, now)) {
    const holder = state.leaseHolder?.match(/^(.+):(\d+)@(.+)$/);
    const pid = holder?.[1] === state.leaseToken ? holder[2] : 'unknown';
    text += `; uploading since ${instant(state.lastAttemptAt)} (process ${pid})`;
  } else if (state.lastOutcome === 'uploading' || state.lastOutcome === 'interrupted') {
    text += `; interrupted at ${instant(state.lastAttemptAt)}`;
    if (!refusal) text += '; the next server retries the pending upload';
  } else if (state.lastOutcome) text += `; ${state.lastOutcome}`;
  if (state.firstOwedAt != null) text += '; pending';
  if (state.blocked) {
    const reason = state.pauseReason ?? legacyUploadPause(state.lastError);
    text += `; automatic uploads paused since ${instant(state.pausedAt ?? state.lastAttemptAt)}; reason ${reason}`;
    if (reason === 'deleted' || reason === 'replaced')
      text +=
        '; closes and manual uploads are held; restoring this as a new project is not available in this version';
  }
  // Old errors may recommend a close or even a deletion. Leave them intact in the registry.
  if (refusal) return `${text}.`;
  if (state.nextCheckAt != null) text += `; next check ${instant(state.nextCheckAt)}`;
  else if (state.authFirstFailedAt != null) text += '; credentials awaiting recheck';
  if (!state.blocked && state.authFirstFailedAt == null && state.nextAttemptAt != null)
    text += `; next automatic try ${instant(state.nextAttemptAt)}`;
  if (state.lastError && !state.blocked) {
    const error = boundUploadError(state.lastError.replace(/[\r\n\t]+/g, ' '), 120);
    // Registration and owner conflicts keep up to 2000 characters. Never cut a remedy in half.
    text +=
      compact && error.length > 120
        ? '; see rbook_status for the full error'
        : `; ${error.replace(/\.$/, '')}`;
  }
  return `${text}.`;
}

// A migration guard or a second hard link bars sending, not identification of past work.
// Never follow links inside the root or open a device, pipe or unexpected SQLite sidecar.
function historyFile(root: string): string {
  const { directory, dbPath, legacy } = resolveRecordPaths(root, { allowMigration: true });
  if (
    (legacy && lstatSync(path.join(root, 'rbook'), { throwIfNoEntry: false })) ||
    !lstatSync(directory).isDirectory() ||
    !lstatSync(path.dirname(dbPath)).isDirectory() ||
    !lstatSync(dbPath).isFile() ||
    !sqliteFileSet(dbPath).slice(1).every(plainSqliteFile)
  )
    throw new Error('Cannot identify a regular project database.');
  return dbPath;
}

/** Only the stored ID can connect this live folder to a registry row. Never mint or derive one. */
export function uploadHistoryProjectId(root: string): string | null {
  const file = historyFile(root);
  const before = lstatSync(file, { bigint: true });
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 50 });
  try {
    db.pragma('trusted_schema = OFF');
    // Old or foreign stores without metadata have no ID to match. Actual read faults still surface.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata'").get())
      return null;
    const ids = db
      .prepare("SELECT value FROM metadata WHERE key='project_id' LIMIT 2")
      .pluck()
      .all();
    const after = lstatSync(historyFile(root), { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.birthtimeNs !== after.birthtimeNs
    )
      throw new Error('The project database changed while reading its ID.');
    return ids.length === 1 && typeof ids[0] === 'string' && ids[0].trim() ? ids[0] : null;
  } finally {
    db.close();
  }
}

function startsAfter(root: string, pausedAt: number): number {
  const db = new Database(historyFile(root), { readonly: true, fileMustExist: true, timeout: 50 });
  try {
    // The hook opens the next session at its first write; three already recorded starts exhaust the notice.
    return (
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM sessions
      WHERE julianday(started_at) > julianday(?)`
        )
        .get(new Date(pausedAt).toISOString()) as { count: number }
    ).count;
  } finally {
    db.close();
  }
}

/** Missing or pre-upload registries have no history. Reads never add a column, row or directory. */
function readHistory(root: string, env?: NodeJS.ProcessEnv): UploadState | null {
  const file = path.join(resolveConfigDirectory(env), 'project-graph.sqlite');
  if (!existsSync(file)) return null;
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 50 });
  try {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map(
        (row) => row.name
      )
    );
    if (
      !columns.has('project_id') ||
      !columns.has('store_path') ||
      ![...columns].some((name) => name.startsWith('upload_'))
    )
      return null;
    const projectId = uploadHistoryProjectId(root);
    if (!projectId) return null;
    const projection = Object.entries(FIELDS)
      .map(([alias, column]) => {
        const fallback = ['generation', 'failureCount', 'blocked'].includes(alias) ? '0' : 'NULL';
        return `${columns.has(column) ? `COALESCE(${column},${fallback})` : fallback} AS ${alias}`;
      })
      .join(', ');
    const stamp = columns.has('upload_recovery_state') ? 'upload_recovery_state' : 'NULL';
    const row = db
      .prepare(
        `SELECT store_path, ${projection}, ${stamp} AS recoveryStamp FROM projects WHERE project_id=?${columns.has('archived_at') ? ' AND archived_at IS NULL' : ''}`
      )
      .get(projectId) as (StoredUploadState & { store_path: string }) | undefined;
    return row && isSameDirectory(row.store_path, root) ? normalizeUploadState(row) : null;
  } finally {
    db.close();
  }
}

function boundedReason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 160);
}

export function unavailableUploadHistory(root: string, error: unknown): string {
  const policy = formatUploadNotice(null, Date.now(), uploadPolicyRefusal(root));
  return `${policy} Upload history unavailable: ${boundedReason(error)}`;
}

export function readUploadNotice(
  root: string,
  options: UploadNoticeOptions = {}
): UploadNotice | null {
  let state: UploadState | null;
  try {
    state = readHistory(root, options.env);
  } catch (error) {
    return { state: null, text: unavailableUploadHistory(root, error) };
  }
  let faded = false;
  let warning = '';
  if (
    state &&
    options.sessionStart &&
    (state.pauseReason === 'deleted' || state.pauseReason === 'replaced') &&
    state.pausedAt !== null
  ) {
    try {
      faded = startsAfter(root, state.pausedAt) >= 3;
    } catch (error) {
      warning = ` Cannot count session starts: ${boundedReason(error)}`;
    }
  }
  const refusal = uploadPolicyRefusal(root);
  const now = options.now ?? Date.now();
  const quiet =
    state &&
    !refusal &&
    options.attentionOnly &&
    !state.blocked &&
    state.lastOutcome !== 'failed' &&
    state.lastOutcome !== 'interrupted' &&
    !(state.lastOutcome === 'uploading' && !uploadLeaseIsLive(state, now)) &&
    (state.firstOwedAt === null || now - state.firstOwedAt <= 30 * 60_000);
  const history = faded || quiet ? null : state;
  if (options.sessionStart && !history && !refusal) return null;
  return {
    state,
    text: formatUploadNotice(history, now, refusal, options.attentionOnly) + warning,
  };
}
