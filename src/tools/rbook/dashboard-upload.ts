// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Shared lease and consistent SQLite snapshot for explicit and automatic dashboard uploads;
// ABOUTME: keeps pending work across failure or exit, and removes active or day-old abandoned copies.

import { LEGACY, resolveRecordPaths } from '../../intelligence/legacy-compat';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProjectGraphRegistry } from '../../intelligence/project-graph-registry';
import type { UploadOutcome } from '../../intelligence/project-upload-state';
import { isSameDirectory } from '../../intelligence/resolution-policy';
import { RbookDatabaseClient } from './client';
import {
  assertUploadSource,
  requireUploadSource,
  uploadPolicyRefusal,
  UploadPolicyError,
  type UploadSource,
} from './dashboard-upload-policy';
import { isMembersCopy } from './record-membership';
import {
  sweepStaleRecordCopies as sweepStaleUploadCopies,
  type RecordCopySweepOptions as UploadSweepOptions,
} from './record-temp-copies';

export { sweepStaleUploadCopies, type UploadSweepOptions };

export interface UploadProject {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly dbPath: string;
  readonly name: string;
  readonly registered: boolean;
  /** s96-m13: a copy of a shared record, read from the raw file; isMembersStore says whose. */
  readonly shared: boolean;
}

/**
 * s96-m13 (design §s96-m13 item 3): whether this project's store is a member's copy of a shared
 * record, which never uploads: the copy the authority chain names, after any handover or recovery
 * (ADR s96 §8). An unshared store answers from the raw read alone. A shared one that cannot be read
 * counts as a member's, so it stays quiet, and says so.
 */
export async function isMembersStore(project: UploadProject): Promise<boolean> {
  if (!project.shared) return false;
  const opened = await RbookDatabaseClient.create({
    dbPath: project.dbPath,
    registerProject: false,
    replicaCheck: false,
  });
  if (!opened.success || !opened.data) {
    uploadLog(
      `Did not upload ${project.projectId}: its store could not be read to see whose copy it is (${opened.error?.message ?? 'unread'}).`
    );
    return true;
  }
  try {
    return isMembersCopy(opened.data);
  } finally {
    opened.data.close();
  }
}

export function uploadLog(message: string): void {
  // A host may close stderr before ending stdin; diagnostics must not abort lease cleanup.
  try {
    process.stderr.write(`[CHECKPOINT] ${message}\n`, () => {});
  } catch {
    /* closed pipe */
  }
}

/** Missing metadata means an old/foreign store; query failures remain visible to the caller. */
export function readUploadProject(projectRoot: string): UploadProject | null {
  const root = path.resolve(projectRoot);
  const dbPath = resolveRecordPaths(root).dbPath;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 250 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata'").get())
      return null;
    const values = new Map(
      (
        db
          .prepare(
            "SELECT key,value FROM metadata WHERE key IN ('project_id','project_name','dashboard_registered','replica_id')"
          )
          .all() as Array<{ key: string; value: string | null }>
      ).map((r) => [r.key, r.value])
    );
    const projectId = values.get('project_id');
    if (!projectId) return null;
    return {
      projectId,
      projectRoot: root,
      dbPath,
      name: values.get('project_name') ?? projectId,
      registered: values.get('dashboard_registered') === 'true',
      shared: Boolean(values.get('replica_id')),
    };
  } finally {
    db.close();
  }
}

const UPLOAD_COPY_PREFIX = 'rbook-dashboard-upload-';
const activeUploadCopies = new Set<string>();
let uploadsStopped = false;
let acceptingUploads = true;
const uploadJobs = new Set<Promise<unknown>>();
const heldUploads = new Map<string, () => void>();

/** Reserve the entire job before its first await, including credential resolution and lease waiting. */
export function trackDashboardUpload<T>(work: () => Promise<T>): Promise<T | undefined> {
  if (!acceptingUploads) return Promise.resolve(undefined);
  const job = work();
  uploadJobs.add(job);
  void job.then(
    () => uploadJobs.delete(job),
    () => uploadJobs.delete(job)
  );
  return job;
}

export function stopAcceptingDashboardUploads(): void {
  acceptingUploads = false;
}

export async function drainDashboardUploads(): Promise<void> {
  while (uploadJobs.size) await Promise.allSettled([...uploadJobs]);
}

export function interruptDashboardUploads(): void {
  uploadsStopped = true;
  for (const release of heldUploads.values()) {
    try {
      release();
    } catch (error) {
      uploadLog(`Could not release an interrupted upload: ${errorText(error)}`);
    }
  }
}

export function __resetDashboardUploadLifecycle(): void {
  acceptingUploads = true;
  uploadsStopped = false;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Retain busy copies for shutdown without replacing a refusal or an admitted request's result.
function removeUploadCopy(directory: string): void {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
    activeUploadCopies.delete(directory);
  } catch (error) {
    uploadLog(`Could not remove the active upload copy ${directory}: ${errorText(error)}`);
  }
}

/** Remove only copies this process created; shutdown cannot await a stalled upload's finally. */
export function cleanupActiveUploadCopies(): void {
  uploadsStopped = true;
  for (const directory of activeUploadCopies) removeUploadCopy(directory);
}

export async function withUploadSnapshot<T>(
  source: UploadSource,
  send: (file: string) => Promise<T>,
  sweep: UploadSweepOptions = {}
): Promise<T> {
  if (uploadsStopped) throw new Error('Dashboard upload skipped: server is shutting down.');
  sweepStaleUploadCopies(sweep);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), UPLOAD_COPY_PREFIX));
  activeUploadCopies.add(directory);
  const file = path.join(directory, LEGACY.databaseFile);
  try {
    assertUploadSource(source);
    try {
      const db = new Database(source.dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 5000,
      });
      try {
        await db.backup(file);
      } finally {
        db.close();
      }
    } catch (error) {
      // A moved or withdrawn source is a cancellation. A genuine backup failure still retries.
      assertUploadSource(source);
      throw error;
    }
    assertUploadSource(source);
    if (uploadsStopped) throw new Error('Dashboard upload skipped: server is shutting down.');
    return await send(file);
  } finally {
    removeUploadCopy(directory);
  }
}

/** Both entry points take this lease before registration/reconciliation, snapshot or network work. */
export async function withUploadLease(
  projectRoot: string,
  explicit: boolean,
  send: (source: UploadSource) => Promise<UploadOutcome>,
  options: { waitForLease?: boolean; source?: UploadSource } = {}
): Promise<(UploadOutcome & { readonly unrecordedSuccess?: boolean }) | null> {
  const source = requireUploadSource(projectRoot, options.source);
  const project = readUploadProject(projectRoot);
  if (!project || (!explicit && !project.registered)) return null;
  const registry = await ProjectGraphRegistry.create();
  assertUploadSource(source, project.dbPath);
  let entry = registry.get(project.projectId);
  if (!entry && explicit)
    entry = registry.register({
      project_id: project.projectId,
      store_path: project.projectRoot,
      name: project.name,
    });
  if (!entry || !isSameDirectory(entry.store_path, project.projectRoot))
    throw new Error('Upload project identity does not match its registered store path.');
  assertUploadSource(source);
  if (explicit && !registry.markUploadOwed(project.projectId, Date.now(), true))
    throw new Error('Could not mark the explicit upload owed.');
  if (uploadsStopped) return null;
  assertUploadSource(source);
  let lease = registry.claimUpload(project.projectId, explicit);
  while (!lease && explicit && options.waitForLease !== false && !uploadsStopped) {
    const state = registry.readUploadState(project.projectId);
    if (
      !state?.leaseToken ||
      (state.blocked && ['deleted', 'replaced'].includes(state.pauseReason ?? ''))
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (uploadsStopped) return null;
    assertUploadSource(source);
    lease = registry.claimUpload(project.projectId, explicit);
  }
  if (!lease) {
    assertUploadSource(source);
    return null;
  }
  const claimed = lease;
  let lost = false;
  const keepAlive = setInterval(() => {
    try {
      if (!registry.renewUploadLease(project.projectId, claimed.token)) {
        lost = true;
        uploadLog(
          `Upload lease lost for ${project.projectId}; completion cannot clear pending work.`
        );
      }
    } catch (error) {
      lost = true;
      uploadLog(
        `Upload lease renewal failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }, 60_000);
  keepAlive.unref();
  heldUploads.set(claimed.token, () => {
    clearInterval(keepAlive);
    lost = true;
    registry.finishUpload(project.projectId, claimed, {
      success: false,
      interrupted: true,
      error: 'The server ended before the upload finished.',
    });
  });
  let outcome: UploadOutcome;
  try {
    assertUploadSource(source);
    outcome = await send(source);
  } catch (error) {
    if (error instanceof UploadPolicyError) {
      try {
        if (!registry.cancelUpload(project.projectId, claimed))
          uploadLog(`Could not cancel the lost upload lease for ${project.projectId}.`);
      } catch (failure) {
        uploadLog(
          `Could not release the upload lease for ${project.projectId}: ${errorText(failure)}`
        );
      }
      throw error;
    }
    outcome = { success: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearInterval(keepAlive);
    heldUploads.delete(claimed.token);
  }
  let saved = false;
  let cause = 'the lease was lost or expired';
  try {
    saved = !lost && registry.finishUpload(project.projectId, claimed, outcome);
  } catch (error) {
    if (!outcome.success) throw error;
    uploadLog(`Could not record the upload for ${project.projectId}: ${errorText(error)}`);
    cause = 'the registry write failed';
  }
  if (!saved) {
    const error = outcome.success
      ? `The Dashboard accepted the upload, but its result could not be committed locally because ${cause}.`
      : 'The upload result could not be committed because its lease was lost or expired; recovery is not confirmed.';
    uploadLog(`${project.projectId}: ${error}`);
    return { success: false, error, unrecordedSuccess: outcome.success };
  }
  if (!outcome.success) {
    const detail = uploadPolicyRefusal(projectRoot, source)?.message ?? outcome.error;
    uploadLog(`Upload failed for ${project.projectId}: ${detail ?? 'unknown'}`);
  }
  return outcome;
}
