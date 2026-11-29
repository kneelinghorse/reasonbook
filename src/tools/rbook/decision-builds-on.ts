// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reads builds-on links from decision evidence without changing the stored relation.
// ABOUTME: Both endpoints are local, and the ancestor must precede the decision citing it.

import { storedTimeMs } from './stored-time';
import { LEGACY } from '../../intelligence/legacy-compat';
import type { SpinOutPointer } from './spin-out-types';

export interface BuildsOnDecisionRow {
  readonly id: number;
  readonly project_id: string | null;
  readonly created_at: string | null;
  readonly superseded_by: number | null;
  readonly evidence: string | null;
}

export function decisionEvidenceId(entry: unknown): number | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const { type, id } = entry as { type?: unknown; id?: unknown };
  if (type !== 'decision' || typeof id !== 'string') return undefined;
  const value = Number(id);
  if (Number.isSafeInteger(value) && value > 0 && String(value) === id) return value;
}

function evidenceEntries(evidence: unknown): unknown[] {
  let entries = evidence;
  if (typeof entries === 'string') {
    try {
      entries = JSON.parse(entries);
    } catch {
      return [];
    }
  }
  return Array.isArray(entries) ? entries : [];
}

export function decisionEvidenceIds(evidence: unknown): number[] {
  const ids = new Set<number>();
  for (const entry of evidenceEntries(evidence)) {
    const id = decisionEvidenceId(entry);
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

/** A copied row needs the remap marker from its own inbound operation. */
export function isLocalDecisionEvidence(
  evidence: unknown,
  origin: SpinOutPointer | undefined
): boolean {
  if (!origin) return true;
  return evidenceEntries(evidence).some((value) => {
    if (!value || typeof value !== 'object') return false;
    const entry = value as { type?: unknown; decisionEvidenceMapped?: unknown };
    return (
      entry.type === LEGACY.evidenceType && entry.decisionEvidenceMapped === origin.operationId
    );
  });
}

/** The caller has found the reference in source.evidence. A correction takes precedence. */
export function isBuildsOnTarget(
  source: BuildsOnDecisionRow,
  target: BuildsOnDecisionRow,
  projectId: string
): boolean {
  if (
    source.id === target.id ||
    target.superseded_by === source.id ||
    (source.project_id !== null && source.project_id !== projectId) ||
    (target.project_id !== null && target.project_id !== projectId)
  )
    return false;
  const sourceTime = storedTimeMs(source.created_at);
  const targetTime = storedTimeMs(target.created_at);
  return targetTime < sourceTime || (targetTime === sourceTime && target.id < source.id);
}
