// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Pays durable dashboard upload debt for projects opened by this running server.
// ABOUTME: A single unref timer uses a fresh request context; reads never mark a project dirty.

import {
  requireUploadSource,
  assertUploadSource,
  uploadPolicyRefusal,
  UploadPolicyError,
} from './dashboard-upload-policy';
import { isDirectoryEdition } from '../../edition';
import {
  formatUploadNotice,
  unavailableUploadHistory,
  uploadHistoryProjectId,
} from './dashboard-upload-notice';
import { settingIsOff } from '../../intelligence/legacy-compat';
import { ProjectGraphRegistry } from '../../intelligence/project-graph-registry';
import { isSameDirectory } from '../../intelligence/resolution-policy';
import { triggerCheckpointBackfill } from './checkpoint-backfill';
import {
  isMembersStore,
  readUploadProject,
  uploadLog,
  stopAcceptingDashboardUploads,
  __resetDashboardUploadLifecycle,
} from './dashboard-upload';
import { isReadOnlyAgentSession } from './read-only-agent-guard';
import { captureToolCall, unwrapCapturedToolCallError } from './tool-call-context';
import { withoutCodexRequest } from '../../codex-request-context';

const opened = new Set<string>();
const pending = new Set<Promise<unknown>>();
let timer: NodeJS.Timeout | undefined;
const enabled = (): boolean =>
  !isDirectoryEdition() && !settingIsOff('RBOOK_CHECKPOINT_SYNC') && !isReadOnlyAgentSession();

function launch(projectRoot: string): void {
  // setInterval inherits its creator's AsyncLocalStorage. Replace that context so later uploads
  // never write into the read/write call that happened to open this project first.
  const job = withoutCodexRequest(() =>
    captureToolCall('write', async () => {
      if (!enabled()) return;
      const source = requireUploadSource(projectRoot);
      await triggerCheckpointBackfill({ projectRoot, force: false, automatic: true, source });
    })
  ).catch((caught: unknown) => {
    const error = unwrapCapturedToolCallError(caught);
    if (error instanceof UploadPolicyError && error.code === 'PROJECT_UPLOAD_OFF') return;
    uploadLog(`Automatic upload failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  pending.add(job);
  void job.finally(() => pending.delete(job));
}

function startTimer(): void {
  if (timer || !enabled()) return;
  timer = setInterval(() => {
    if (enabled()) for (const root of opened) launch(root);
  }, 60_000);
  timer.unref();
}

export async function observeDashboardUploadProject(projectRoot: string): Promise<void> {
  if (!enabled() || opened.has(projectRoot)) return;
  opened.add(projectRoot);
  startTimer();
  launch(projectRoot);
}

export async function markDashboardUploadOwed(
  projectRoot: string,
  writtenPath?: string
): Promise<void> {
  if (!enabled()) return;
  try {
    const source = requireUploadSource(projectRoot);
    assertUploadSource(source, writtenPath);
    const project = readUploadProject(projectRoot);
    // s96-m13: a member's copy of a shared record never uploads; only the owner's copy does.
    if (!project?.registered || (await isMembersStore(project))) return;
    const graph = await ProjectGraphRegistry.create();
    const entry = graph.get(project.projectId);
    assertUploadSource(source, project.dbPath);
    if (
      !entry ||
      !isSameDirectory(entry.store_path, project.projectRoot) ||
      !graph.markUploadOwed(project.projectId)
    )
      throw new Error('Written store does not match an active project registry row.');
    await observeDashboardUploadProject(projectRoot);
  } catch (error) {
    if (error instanceof UploadPolicyError && error.code === 'PROJECT_UPLOAD_OFF') return;
    uploadLog(
      `Could not mark upload owed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export async function readDashboardUploadStatus(projectRoot: string): Promise<string | null> {
  try {
    const graph = await ProjectGraphRegistry.create();
    const projectId = uploadHistoryProjectId(projectRoot);
    const entry = projectId ? graph.get(projectId) : undefined;
    const state =
      projectId && entry?.archived_at === null && isSameDirectory(entry.store_path, projectRoot)
        ? graph.readUploadState(projectId)
        : null;
    return formatUploadNotice(state, Date.now(), uploadPolicyRefusal(projectRoot));
  } catch (error) {
    return unavailableUploadHistory(projectRoot, error);
  }
}

export async function __drainDashboardUploads(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}

export function stopDashboardUploadScheduler(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  opened.clear();
  stopAcceptingDashboardUploads();
}

export async function __resetDashboardUploadScheduler(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = undefined;
  opened.clear();
  await __drainDashboardUploads();
  __resetDashboardUploadLifecycle();
}
