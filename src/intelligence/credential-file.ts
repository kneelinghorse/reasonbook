// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m08: reads credentials.json as missing, read, or unreadable with its reason, so a file that exists but
// ABOUTME: cannot be read, parsed or validated is never taken for an empty store and overwritten.
import { promises as fs } from 'fs';

/** What a remedy for an unusable credentials file says, at every site that refuses on one. */
export const CREDENTIALS_FILE_REMEDY =
  'Repair its JSON, or move it aside and sign in again with rbook_auth(action="login_init"), then login_complete; the keys it held stay valid on reasonbook.ai until revoked.';

/**
 * A credentials file that exists and cannot be used; nothing writes over it. `issuedKeyId` is set
 * when the save came after reasonbook.ai issued a key, which is then lost (critic round 1).
 */
export class CredentialFileUnreadableError extends Error {
  readonly code = 'CREDENTIALS_FILE_UNREADABLE';
  constructor(
    readonly file: string,
    readonly reason: string,
    readonly issuedKeyId?: string
  ) {
    super(
      issuedKeyId
        ? `reasonbook.ai issued key ${issuedKeyId}, but the credentials file ${file} ${reason}, so the key was not saved and the file was not changed. ${CREDENTIALS_FILE_REMEDY}`
        : `The credentials file ${file} ${reason}, so it was not changed. ${CREDENTIALS_FILE_REMEDY}`
    );
    this.name = 'CredentialFileUnreadableError';
  }

  /** The same refusal for a save after reasonbook.ai issued `keyId`: the file broke after its check. */
  withIssuedKey(keyId: string): CredentialFileUnreadableError {
    return new CredentialFileUnreadableError(this.file, this.reason, keyId);
  }
}

export interface CredentialFileContent {
  readonly version: number;
  readonly userScopedKeys: Record<string, unknown>;
  readonly projectKeys: Record<string, unknown>;
  readonly updatedAt?: string;
}

export type CredentialFileRead =
  | { readonly state: 'missing' }
  | { readonly state: 'read'; readonly content: CredentialFileContent; readonly mtimeMs: number }
  | { readonly state: 'unreadable'; readonly reason: string; readonly mtimeMs: number | null };

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Read the file once. `available` re-checks the config folder (a migration in progress throws, and
 * must never become an empty store); it runs after each filesystem step, as the store's loader did.
 */
export async function readCredentialFile(
  file: string,
  available: () => void
): Promise<CredentialFileRead> {
  let raw: string;
  let mtimeMs: number;
  try {
    const stat = await fs.stat(file);
    available();
    mtimeMs = stat.mtimeMs;
    raw = await fs.readFile(file, 'utf-8');
    available();
  } catch (error) {
    available();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable', reason: `cannot be read (${message(error)})`, mtimeMs: null };
  }
  let parsed: Partial<CredentialFileContent> | null;
  try {
    parsed = JSON.parse(raw) as Partial<CredentialFileContent> | null;
  } catch (error) {
    return { state: 'unreadable', reason: `is not valid JSON (${message(error)})`, mtimeMs: null };
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.version !== 'number' ||
    !parsed.userScopedKeys ||
    !parsed.projectKeys
  )
    return {
      state: 'unreadable',
      reason:
        'is JSON but not a credentials file (it needs version, userScopedKeys and projectKeys)',
      mtimeMs,
    };
  return { state: 'read', content: parsed as CredentialFileContent, mtimeMs };
}

/**
 * The structured refusal a tool returns for an unusable credentials file: before any request it
 * says no key was requested; after reasonbook.ai issued one, it names that key, which was not saved.
 */
export function credentialFileRefusal(error: CredentialFileUnreadableError): {
  code: string;
  message: string;
  suggestion: string;
} {
  if (error.issuedKeyId)
    return {
      code: error.code,
      message: `reasonbook.ai issued key ${error.issuedKeyId}, but the credentials file ${error.file} ${error.reason}, so the key was not saved.`,
      suggestion: `${CREDENTIALS_FILE_REMEDY} Then revoke the lost key with rbook_auth(action="revoke", keyId="${error.issuedKeyId}").`,
    };
  return {
    code: error.code,
    message: `The credentials file ${error.file} ${error.reason}, so it was not changed and no key was requested.`,
    suggestion: CREDENTIALS_FILE_REMEDY,
  };
}
