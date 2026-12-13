// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Gives each explicit close a local upload receipt before its detached work begins.
// ABOUTME: Reports gates, durable holds and last success without waiting for a network request.

import { ProjectGraphRegistry } from '../../intelligence/project-graph-registry';
import { isSameDirectory } from '../../intelligence/resolution-policy';
import { resolveSenderContext } from '../../intelligence/sender-context';
import {
  readUploadSource,
  assertUploadSource,
  uploadPolicyRefusal,
  UploadPolicyError,
  type UploadSource,
} from './dashboard-upload-policy';
import { whyCloseUploadsNothing } from './checkpoint-backfill';
import { isMembersStore, readUploadProject } from './dashboard-upload';
import { isReadOnlyAgentSession } from './read-only-agent-guard';
import { uploadHistoryProjectId } from './dashboard-upload-notice';

export interface DashboardUploadReceipt {
  readonly started: boolean;
  readonly why:
    | 'off'
    | 'project-off'
    | 'signed-out'
    | 'members-copy'
    | 'read-only'
    | 'deleted'
    | 'replaced'
    | 'no-store'
    | 'unavailable'
    | null;
  readonly lastSuccessAt: string | null;
  readonly paused: { readonly since: string | null; readonly reason: string } | null;
  readonly nextAttemptAt: string | null;
  readonly error?: string;
  readonly projectPolicy?: 'off' | 'unavailable';
}

const iso = (value: number | null | undefined): string | null =>
  value == null ? null : new Date(value).toISOString();

function policyDetails(
  refusal?: UploadPolicyError
): Pick<DashboardUploadReceipt, 'projectPolicy' | 'error'> {
  if (!refusal) return {};
  return refusal.code === 'PROJECT_UPLOAD_OFF'
    ? { projectPolicy: 'off' }
    : { projectPolicy: 'unavailable', error: refusal.message.slice(0, 240) };
}

export async function closeUploadReceipt(
  projectRoot?: string,
  start?: (source: UploadSource) => void
): Promise<DashboardUploadReceipt> {
  const empty = { started: false, lastSuccessAt: null, paused: null, nextAttemptAt: null };
  let why: DashboardUploadReceipt['why'] = null;
  let root = projectRoot;
  let source: UploadSource | undefined;
  try {
    why = isReadOnlyAgentSession() ? 'read-only' : await whyCloseUploadsNothing();
    root ??= (await resolveSenderContext({ requireSenderIdentity: false, heal: false }))
      .projectRoot;
    let policy: Pick<DashboardUploadReceipt, 'projectPolicy' | 'error'> = {};
    try {
      source = readUploadSource(root);
    } catch (error) {
      if (!(error instanceof UploadPolicyError)) throw error;
      policy = policyDetails(error);
    }
    // Identification for the receipt never creates a source or admits detached work.
    const project = source ? readUploadProject(root) : null;
    if (source && !project)
      return {
        ...empty,
        why: why ?? 'no-store',
        ...policyDetails(uploadPolicyRefusal(root, source)),
      };
    const graph = await ProjectGraphRegistry.create();
    // A restore can replace the store while the registry opens. Several IDs can name its path.
    const id = uploadHistoryProjectId(root);
    const entry = id && (!project || id === project.projectId) ? graph.get(id) : undefined;
    const state =
      id && entry?.archived_at === null && isSameDirectory(entry.store_path, root)
        ? graph.readUploadState(id)
        : null;
    const held =
      state?.blocked && (state.pauseReason === 'deleted' || state.pauseReason === 'replaced')
        ? state.pauseReason
        : null;
    let gate: DashboardUploadReceipt['why'] = held ?? why;
    if (source && project) {
      if (!gate && (await isMembersStore(project))) gate = 'members-copy';
      try {
        assertUploadSource(source, project.dbPath);
      } catch (error) {
        if (!(error instanceof UploadPolicyError)) throw error;
        policy = policyDetails(error);
        gate ??= policy.projectPolicy === 'off' ? 'project-off' : 'unavailable';
      }
    } else gate ??= 'unavailable';
    const receipt: DashboardUploadReceipt = {
      started: gate === null,
      why: gate,
      ...policy,
      lastSuccessAt: iso(state?.lastSyncedAt),
      nextAttemptAt: gate ? null : iso(state?.nextAttemptAt),
      paused: state?.blocked
        ? {
            since: iso(state.pausedAt ?? state.lastAttemptAt),
            reason: state.pauseReason ?? 'unknown',
          }
        : null,
    };
    if (receipt.started && source) start?.(source);
    return receipt;
  } catch (error) {
    // A failed registry read cannot stand in for the project's independent upload setting.
    const policy = policyDetails(
      error instanceof UploadPolicyError
        ? error
        : root
          ? uploadPolicyRefusal(root, source)
          : undefined
    );
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ...empty,
      why: why ?? 'unavailable',
      ...policy,
      error: (policy.error && policy.error !== detail ? `${policy.error} ${detail}` : detail)
        .replace(/[\r\n\t]+/g, ' ')
        .slice(0, 240),
    };
  }
}

export function formatUploadReceipt(receipt: DashboardUploadReceipt): string {
  return (
    `Dashboard upload: ${receipt.started ? 'started for this close (background work, delivery unconfirmed)' : `not started (${receipt.why})`}` +
    (receipt.projectPolicy &&
    receipt.why !== 'project-off' &&
    !(receipt.why === 'unavailable' && receipt.projectPolicy === 'unavailable')
      ? receipt.projectPolicy === 'off'
        ? '; project uploads off'
        : '; project upload policy unavailable'
      : '') +
    (receipt.paused
      ? `; paused since ${receipt.paused.since ?? 'unknown'} (${receipt.paused.reason})`
      : '') +
    `; last success ${receipt.lastSuccessAt ?? (receipt.error ? 'unknown' : 'never')}` +
    (receipt.nextAttemptAt ? `; next automatic try ${receipt.nextAttemptAt}` : '') +
    (receipt.error ? `; ${receipt.error.replace(/[\r\n\t]+/g, ' ').replace(/\.$/, '')}` : '') +
    '.'
  );
}
