// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Orders only the selected decision rows by verified builds-on links.
// ABOUTME: Reads link metadata in one query and leaves unrelated rank slots alone.

import {
  decisionEvidenceIds,
  isLocalDecisionEvidence,
  isBuildsOnTarget,
  type BuildsOnDecisionRow,
} from './decision-builds-on';
import type { RowQuery } from './record-conflict-marks';
import type { SpinOutRead } from './spin-out-read';

type SpinOutOrigins = Pick<SpinOutRead, 'origin'>;

export function readBuildsOnRows(
  query: RowQuery,
  columns: ReadonlySet<string>,
  ids: readonly number[]
): BuildsOnDecisionRow[] {
  if (!ids.length || !columns.has('evidence') || !columns.has('created_at')) return [];
  return query<BuildsOnDecisionRow>(
    `SELECT id, created_at, evidence,
      ${columns.has('project_id') ? 'project_id' : 'NULL AS project_id'},
      ${columns.has('superseded_by') ? 'superseded_by' : 'NULL AS superseded_by'}
    FROM strategic_decisions WHERE id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(ids)]
  );
}

/** An old copied row's numeric IDs may still name decisions in its source project. */
export function buildsOnCandidateIds(
  source: Pick<BuildsOnDecisionRow, 'id' | 'evidence'>,
  spinOut: SpinOutOrigins
): number[] {
  if (!isLocalDecisionEvidence(source.evidence, spinOut.origin('decision', source.id))) return [];
  return decisionEvidenceIds(source.evidence);
}

export function buildsOnTargets(
  source: BuildsOnDecisionRow,
  rows: ReadonlyMap<number, BuildsOnDecisionRow>,
  projectId: string,
  spinOut: SpinOutOrigins
): number[] {
  return buildsOnCandidateIds(source, spinOut).filter((id) => {
    const target = rows.get(id);
    return target !== undefined && isBuildsOnTarget(source, target, projectId);
  });
}

/** Topologically order each linked component within the slots it already occupies. */
export function orderBuildsOn<T extends { readonly id: number }>(
  items: readonly T[],
  targetsBySource: ReadonlyMap<number, readonly number[]>
): T[] {
  const ids = new Set(items.map((item) => item.id));
  const components = new Map<number, Set<number>>();
  const incoming = new Map<number, number>();
  for (const item of items) {
    for (const target of targetsBySource.get(item.id) ?? []) {
      if (!ids.has(target)) continue;
      incoming.set(target, (incoming.get(target) ?? 0) + 1);
      const joined = new Set([
        ...(components.get(item.id) ?? [item.id]),
        ...(components.get(target) ?? [target]),
      ]);
      for (const member of joined) components.set(member, joined);
    }
  }

  const ordered = [...items];
  for (const members of new Set(components.values())) {
    const slots = items.flatMap((item, slot) => (members.has(item.id) ? [slot] : []));
    const pending = slots.map((slot) => items[slot]);
    for (const slot of slots) {
      const next = pending.findIndex((item) => (incoming.get(item.id) ?? 0) === 0);
      // Valid edges always point backward in time and id order. Keep the input if that changes.
      if (next === -1) return [...items];
      const [head] = pending.splice(next, 1);
      ordered[slot] = head;
      for (const target of targetsBySource.get(head.id) ?? []) {
        if (ids.has(target)) incoming.set(target, (incoming.get(target) ?? 0) - 1);
      }
    }
  }
  return ordered;
}

/** The prompt paths cap the input before reaching this one metadata query. */
export function rankSelectedBuildsOn<T extends { readonly id: number }>(
  query: RowQuery,
  columns: ReadonlySet<string>,
  items: T[],
  projectId: string,
  spinOut: SpinOutOrigins
): T[] {
  if (items.length < 2) return items;
  const metadata = readBuildsOnRows(
    query,
    columns,
    items.map((item) => item.id)
  );
  if (!metadata.length) return items;
  const rows = new Map(metadata.map((row) => [row.id, row]));
  const links = new Map(
    metadata.map((row) => [row.id, buildsOnTargets(row, rows, projectId, spinOut)])
  );
  return orderBuildsOn(items, links);
}
