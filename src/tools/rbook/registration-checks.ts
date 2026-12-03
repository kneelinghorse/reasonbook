// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A close's registration checks and refusals (s114-m07): the owner a store names must be signed in for its
// ABOUTME: first registration, a store already on reasonbook.ai gets remedies that can be followed, and local reads say so.
import type { RbookDatabaseClient } from './client';
import type { DashboardClient } from './dashboard-client';
import { RbookErrors } from './errors';
import type { RbookToolError } from './types';
import { CredentialStore } from '../../intelligence/credential-store';
import {
  CredentialFileUnreadableError,
  credentialFileRefusal,
} from '../../intelligence/credential-file';
import { OWNER_MISMATCH_PREFIX } from '../../intelligence/project-upload-reader';

/**
 * s114-m07 (next step 937, W1): a local read that fails names the store. An explicit close may have
 * asked reasonbook.ai for the account first, so the message says nothing was uploaded, not sent.
 */
export function storeReadFailure(file: string, what: string, reason?: string): RbookToolError {
  return {
    code: 'DB_QUERY_FAILED',
    message: `Could not read ${what} from this store, ${file}${reason ? ` (${reason})` : ''}. Nothing was uploaded.`,
    suggestion: 'Check that this store can be read, then close again.',
  };
}

/**
 * s114-m07 (decision 1921): a user-key close of a store holding a listed record's id without its
 * flag, with only remedies that can be followed. A user key cannot heal the flag (decision 1841), a
 * rename keeps the record's id, and reissue issues no key for such a store. A close resolves this
 * folder's project key before any user key, so a stored key row here means reasonbook.ai refused it
 * and the close took the owner's user key (dashboard-upload-attempt.ts). Deletion is named then only
 * on the pause a key refused for 15 minutes sets, since a key refused once may answer again (critic
 * round 2). UNVERIFIED-ASSUMPTION: what deletion removes is read from the dashboard's source at 72bf7db.
 */
export async function alreadyExistsRefusal(
  existing: { readonly name: string; readonly slug: string },
  projectRoot: string | undefined
): Promise<RbookToolError> {
  let hasProjectKey = false;
  try {
    hasProjectKey =
      projectRoot !== undefined &&
      (await (await CredentialStore.create()).getProjectKey(projectRoot)) !== undefined;
  } catch {
    hasProjectKey = false;
  }
  const copy =
    'If this store is a copy or a different project, no command detaches it from that record yet; renaming it does not.';
  const route = `delete "${existing.name}" on reasonbook.ai and close again, with no manual upload in between: this store registers anew. The dashboard's copy, its shares and its keys go with the deleted project, and every other copy of this store stops uploading. ${copy}`;
  return {
    code: 'DASHBOARD_PROJECT_ALREADY_EXISTS',
    message: `Registration refused: reasonbook.ai already lists this store's dashboard id as "${existing.name}" (${existing.slug}). Creating another project would duplicate its record. Nothing was uploaded.`,
    suggestion: hasProjectKey
      ? `reasonbook.ai refused this folder's project key, so this close was signed by your user key, which cannot mark the store registered. If this store is "${existing.name}"'s own, restore "${existing.name}" on reasonbook.ai if it is archived and close again: once this folder's key answers, a close it signs can mark the store registered. If rbook_status() then shows automatic uploads paused with reason project-key, ${route}`
      : `If this store is "${existing.name}"'s own and this machine holds no project key for its folder, ${route}`,
  };
}

/**
 * s114-m07 and s114-m08: what stops a registration, in order, before it is sent. A stored id that
 * reasonbook.ai lists as this account's (archived records included) is refused as already listed; a
 * store with no id registers only under the owner it names; and a registration signed by a stored
 * user key, whose answer carries a project key the capture writes (project-key-capture.ts), is
 * refused when the credentials file could not take it, since that key would be issued and lost. An
 * environment key carries no key id and captures nothing, so it is not checked.
 */
export async function registrationRefusal(
  client: RbookDatabaseClient,
  dashClient: DashboardClient,
  storedId: string | undefined,
  projectRoot: string | undefined
): Promise<RbookToolError | null> {
  if (storedId) {
    const owned = await dashClient.listOwnedProjects();
    if (!owned.success || !owned.data)
      return owned.error ?? RbookErrors.dashboardError('The owned-project listing had no data.');
    const existing = owned.data.projects.find((project) => project.id === storedId);
    if (existing) return alreadyExistsRefusal(existing, projectRoot);
  } else {
    const refused = await firstRegistrationRefusal(client, dashClient);
    if (refused) return refused;
  }
  if (!dashClient.authenticatingKeyId) return null;
  try {
    await (await CredentialStore.create()).assertWritable();
    return null;
  } catch (error) {
    if (error instanceof CredentialFileUnreadableError) return credentialFileRefusal(error);
    throw error;
  }
}

/** The owner guard below for a store's first registration, reading the owner it names. */
export async function firstRegistrationRefusal(
  client: RbookDatabaseClient,
  dashClient: DashboardClient
): Promise<RbookToolError | null> {
  const owner = client.getOne<{ value: string }>("SELECT value FROM metadata WHERE key = 'owner'");
  if (!owner.success) return storeReadFailure(client.path, 'its owner', owner.error?.message);
  return confirmRegistrationOwner(owner.data?.value?.trim() || null, dashClient);
}

/**
 * s114-m07 (the plan's wrong-account guard, under decision 1921): a store that names an owner and
 * holds no dashboard registration registers only while that owner is signed in. The owner field is
 * written in one place (owner-resolution.ts): the account signed in at the store's first checkpoint
 * or message send. Returns why not, or null. A /me that fails keeps its own error and code, so a 401
 * stays DASHBOARD_AUTH_FAILED and the auth recheck runs; one that names no user refuses too.
 *
 * Not covered, as the plan admits: a store that names no owner, which registers under whoever signs
 * in; a store with a dashboard username and no owner; and a flagged store that names an owner and
 * holds no dashboard id, which syncs by slug (decision 1863). A message send does not run this. A
 * later automatic probe stores an error's message alone, so it overwrites the stored remedy until
 * the next explicit close stores it again (dashboard-upload-auth.ts).
 */
export async function confirmRegistrationOwner(
  owner: string | null,
  dashClient: DashboardClient
): Promise<RbookToolError | null> {
  if (!owner) return null;
  const me = await dashClient.getMyProjects();
  if (!me.success || !me.data)
    return me.error ?? RbookErrors.dashboardError('The account answer had no data.');
  const account = me.data.user?.username?.trim();
  const remedy = `Sign in as ${owner} with rbook_auth(action="login_init"), then login_complete, and close again.`;
  if (!account)
    return {
      code: 'DASHBOARD_OWNER_MISMATCH',
      message: `${OWNER_MISMATCH_PREFIX}this store names ${owner} as its owner and holds no dashboard registration, and reasonbook.ai did not say which account is signed in, so nothing was registered or uploaded.`,
      suggestion: remedy,
    };
  if (account !== owner)
    return {
      code: 'DASHBOARD_OWNER_MISMATCH',
      message: `${OWNER_MISMATCH_PREFIX}this store names ${owner} as its owner and holds no dashboard registration, and the signed-in account is ${account}. Sign in as ${owner} to register it there. No command moves a store to another account yet; nothing was registered or uploaded.`,
      suggestion: remedy,
    };
  return null;
}
