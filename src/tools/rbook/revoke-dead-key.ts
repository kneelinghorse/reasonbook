// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m08 (next step 948): revoke drops a project key the dashboard no longer has, when the revoke
// ABOUTME: answers 404 or 403 and the key itself answers 401, removing its local rows and nothing that still signs in.
import type { CredentialStore } from '../../intelligence/credential-store';
import { forgetDashboardIdentity } from '../../intelligence/user-author';
import { DashboardClient } from './dashboard-client';
import type { RbookToolError } from './types';

/** What a dead key's drop removed: its rows, the pending-revoke slots it held, and the address asked. */
export interface DeadKeyDrop {
  readonly removedFolders: readonly string[];
  readonly pendingClearedFolders: readonly string[];
  readonly baseUrl: string;
}

function httpStatus(error: RbookToolError | undefined): number | undefined {
  const state = error?.currentState;
  if (state && typeof state === 'object' && typeof state.httpStatus === 'number')
    return state.httpStatus;
  return error?.code === 'DASHBOARD_AUTH_FAILED' ? 401 : undefined;
}

async function refusedBy401(client: DashboardClient): Promise<boolean> {
  const me = await client.getMyProjects();
  return !me.success && httpStatus(me.error) === 401;
}

/**
 * The dashboard refused the revoke of a locally stored project key with 404 or 403. Each local row
 * whose active key is `keyId` is probed through its folder's own resolution (decision 832), which
 * must resolve that very key, project-scoped; a pending-revoke slot holding it beside a live key is
 * probed with a direct client, since the resolvers take no key override. Only when every probe
 * answers 401 are the rows removed and the slots cleared; otherwise nothing is written and null
 * keeps the revoke's refusal.
 *
 * UNVERIFIED-ASSUMPTION (the plan's s114-m08 section): the statuses 404, 403 and 401 are read from
 * the dashboard's source at 72bf7db, not the deployed service; any other answer keeps the row.
 * Admitted limits: credentials are not scoped to a dashboard address, so a key another address issued
 * answers 404 and 401 here and is dropped while alive there, which is why the answer names the
 * address asked; and credential writes are atomic but not serialized across processes.
 */
export async function dropDeadProjectKey(
  store: CredentialStore,
  keyId: string,
  refusal: RbookToolError | undefined,
  baseUrl: string
): Promise<DeadKeyDrop | null> {
  const status = httpStatus(refusal);
  if (status !== 404 && status !== 403) return null;
  const rows = Object.entries(await store.listProjectKeys());
  const active = rows.filter(([, record]) => record.keyId === keyId);
  const pending = rows.filter(
    ([, record]) => record.keyId !== keyId && record.pendingRevoke?.keyId === keyId
  );
  if (active.length + pending.length === 0) return null;

  for (const [folder, record] of active) {
    // A row with no key has nothing to probe: an empty key falls back to a password sign-in, whose
    // refusal says nothing about this key (critic round 1).
    if (!record.key) return null;
    const resolved = await DashboardClient.fromEnvForProject(folder, { credentialStore: store });
    const signing = await store.getProjectKey(folder);
    if (!resolved.success || !resolved.data) return null;
    if (resolved.data.keySource !== 'project-scoped' || signing?.keyId !== keyId) return null;
    if (!(await refusedBy401(resolved.data.client))) return null;
  }
  for (const [, record] of pending) {
    const slot = record.pendingRevoke?.key;
    if (!slot || !(await refusedBy401(new DashboardClient({ baseUrl, apiKey: slot })))) return null;
  }

  // Each row is read again before it changes, so a key this process reissued since the probe stays
  // (critic round 1); other processes' writes are not serialized, as the module notes.
  const removedFolders: string[] = [];
  for (const [folder, record] of active) {
    if ((await store.getProjectKey(folder))?.keyId !== keyId) continue;
    forgetDashboardIdentity(record.key);
    await store.removeProjectKey(folder);
    removedFolders.push(folder);
  }
  const pendingClearedFolders: string[] = [];
  for (const [folder] of pending) {
    if ((await store.getProjectKey(folder))?.pendingRevoke?.keyId !== keyId) continue;
    await store.clearPendingRevoke(folder);
    pendingClearedFolders.push(folder);
  }
  // Nothing changed after all, so the answer keeps the revoke's refusal rather than claim a removal.
  if (removedFolders.length + pendingClearedFolders.length === 0) return null;
  return { removedFolders, pendingClearedFolders, baseUrl };
}
