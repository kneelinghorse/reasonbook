// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Validates local decision evidence before the record and capture writers insert a row.
// ABOUTME: A correction remains authoritative when the same two decisions also share evidence.

import type { RbookDatabaseClient } from './client';
import { decisionEvidenceId, type BuildsOnDecisionRow } from './decision-builds-on';
import { createError, createSuccess, RBOOK_ERROR_CODES } from './errors';
import { getProjectId } from './project-id';
import { isSharedStore } from './replica-identity';
import type { RbookToolResult } from './types';

interface Target extends Record<string, unknown> {
  id: number;
  created_at?: string | null;
  project_id?: string | null;
  status: string | null;
  superseded_by?: number | null;
}

function readTarget(client: RbookDatabaseClient, id: number) {
  return client.getOne<Target>('SELECT * FROM strategic_decisions WHERE id = ?', [id]);
}

function currentSuccessor(
  client: RbookDatabaseClient,
  target: Target,
  local: string
): number | undefined {
  const seen = new Set([target.id]);
  let next = target.superseded_by;
  while (typeof next === 'number' && !seen.has(next)) {
    seen.add(next);
    const row = readTarget(client, next);
    if (!row.success) throw new Error(row.error?.message ?? 'Could not read the successor.');
    if (!row.data || (row.data.project_id != null && row.data.project_id !== local)) return;
    if (row.data.superseded_by == null) return row.data.id;
    next = row.data.superseded_by;
  }
}

function invalidEvidence(id: string, message: string, remedy: string) {
  return createError<never>({
    code: RBOOK_ERROR_CODES.INVALID_PARAMETER,
    field: 'evidence',
    providedValue: id,
    message,
    suggestion: remedy,
  });
}

export function validateDecisionEvidence(
  client: RbookDatabaseClient,
  evidence: readonly { type: string; id: string }[] | undefined,
  supersedes: readonly number[],
  warnings: string[]
): RbookToolResult<BuildsOnDecisionRow[]> {
  const references = evidence?.filter((entry) => entry.type === 'decision');
  if (!references?.length) return createSuccess([]);
  const local = getProjectId(client);
  const seen = new Set<number>();
  const notes: string[] = [];
  const checked: BuildsOnDecisionRow[] = [];
  for (const entry of references) {
    const id = decisionEvidenceId(entry);
    if (id === undefined)
      return invalidEvidence(
        entry.id,
        'Decision evidence requires a positive decimal decision id.',
        'Use the local decision number as a string, with no prefix or leading zero.'
      );
    if (seen.has(id)) continue;
    seen.add(id);
    const target = readTarget(client, id);
    if (!target.success)
      return createError({
        code: RBOOK_ERROR_CODES.DB_QUERY_FAILED,
        message: 'Could not check the target of the decision evidence.',
        suggestion: 'Resolve the store read error, then retry the record.',
      });
    if (!target.data)
      return invalidEvidence(
        entry.id,
        `Evidence names decision #${id}, which does not exist in this store.`,
        isSharedStore(client)
          ? 'Sync this shared copy first, then retry once the decision is available.'
          : 'Show the decision in this project and retry with its local id.'
      );
    if (target.data.project_id != null && target.data.project_id !== local)
      return invalidEvidence(
        entry.id,
        `Evidence decision #${id} belongs to another project.`,
        'Choose a decision from this project as the builds-on target.'
      );
    checked.push({
      id,
      project_id: target.data.project_id ?? null,
      created_at: target.data.created_at ?? null,
      superseded_by: target.data.superseded_by ?? null,
      evidence: null,
    });
    if (target.data.status === 'superseded' || target.data.superseded_by != null) {
      const successor = currentSuccessor(client, target.data, local);
      notes.push(
        successor === undefined
          ? `Evidence target #${id} is superseded. Its local successor could not be determined.`
          : `Evidence target #${id} is superseded. Its current successor is decision #${successor}.`
      );
    }
    if (supersedes.includes(id))
      notes.push(
        `Decision #${id} is listed in both evidence and supersedes. Supersedes takes precedence for this pair.`
      );
  }
  warnings.push(...notes);
  return createSuccess(checked);
}
