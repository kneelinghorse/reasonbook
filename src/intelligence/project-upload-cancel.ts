// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Undo a live upload claim when the local project declines its prepared request.
// ABOUTME: A token fences ownership and raw claim values distinguish marks from newer outcomes.

import type Database from 'better-sqlite3';
import { UPLOAD_STAMP_SQL } from './project-upload-reader';

export interface UploadLease {
  readonly token: string;
  readonly generation: number;
}

// Only the outcome and recovery fields written by claimUpload. Treat them as a unit so a
// newer result never inherits a mismatched stamp. Older clients can leave stale or NULL fields.
const RECOVERY = [
  'upload_last_attempt_at',
  'upload_last_outcome',
  'upload_next_check_at',
  'upload_pause_reason',
  'upload_paused_at',
  'upload_auth_first_failed_at',
  'upload_next_attempt_at',
  'upload_failure_count',
  'upload_recovery_state',
] as const;
export const CLAIM_FIELDS = [...RECOVERY, 'upload_first_after_claim_at'].join(', ');
type ClaimFields = Readonly<
  Record<(typeof RECOVERY)[number] | 'upload_first_after_claim_at', string | number | null>
>;

export interface ClaimedUpload extends UploadLease {
  readonly before: ClaimFields;
  readonly claimed: ClaimFields;
}

export function readClaimFields(db: Database.Database, id: string): ClaimFields | undefined {
  return db.prepare(`SELECT ${CLAIM_FIELDS} FROM projects WHERE project_id = ?`).get(id) as
    | ClaimFields
    | undefined;
}

/** Never restore a previous holder. A concurrent mark owns its generation and first write time. */
export function cancelUpload(
  db: Database.Database,
  id: string,
  lease: ClaimedUpload,
  clock: number | (() => number) = Date.now
): boolean {
  return db
    .transaction(() => {
      const live = readClaimFields(db, id);
      if (!live) return false;
      let restore = '';
      if (RECOVERY.every((name) => live[name] === lease.claimed[name])) {
        restore = RECOVERY.map((name) => `, ${name} = @${name}`).join('');
      } else if (
        live.upload_last_attempt_at === lease.claimed.upload_last_attempt_at &&
        live.upload_last_outcome === lease.claimed.upload_last_outcome
      ) {
        // A probe with a different clock can update recovery without replacing our token.
        // Undo just our attempt. Carry forward a valid probe stamp, never bless a stale one.
        restore = `, upload_last_attempt_at = @upload_last_attempt_at,
          upload_last_outcome = @upload_last_outcome,
          upload_recovery_state = CASE WHEN upload_recovery_state IS ${UPLOAD_STAMP_SQL}
            THEN json_array(CAST(@upload_last_attempt_at AS INTEGER),@upload_last_outcome,
              upload_last_error,last_synced_at,COALESCE(upload_blocked,0))
            ELSE upload_recovery_state END`;
      }
      const result = db
        .prepare(
          `UPDATE projects SET upload_lease_token = NULL, upload_lease_holder = NULL,
       upload_lease_expires_at = NULL,
       upload_first_after_claim_at = COALESCE(upload_first_after_claim_at, @upload_first_after_claim_at)
       ${restore}
       WHERE project_id = @id AND archived_at IS NULL
       AND upload_lease_token = @token AND upload_lease_expires_at > @now`
        )
        // BEGIN IMMEDIATE may have waited past expiry.
        .run({
          ...lease.before,
          id,
          token: lease.token,
          now: typeof clock === 'function' ? clock() : clock,
        });
      return result.changes > 0;
    })
    .immediate();
}
