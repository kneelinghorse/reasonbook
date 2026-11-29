// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s92-m08 — rbook_decisions(action="show"): one decision in full, by id. Retrieval answers
// ABOUTME: carry 300-character previews, and this is how an agent expands one of them.

import {
  prepareSpinOutRead,
  spinOutDetails,
  spinOutPointerLines,
  type SpinOutDetails,
  type SpinOutRead,
} from './spin-out-read';
import { frameForeignText } from '../../intelligence/provenance-frame';
import { withClientAsync, type RbookDatabaseClient } from './client';
import { createError, createSuccess, RbookErrors, RBOOK_ERROR_CODES } from './errors';
import { appendWarnings } from './format-warnings';
import { authorNamesSince, authorReading } from './author-name';
import {
  decisionEvidenceIds,
  isLocalDecisionEvidence,
  isBuildsOnTarget,
} from './decision-builds-on';
import { getProjectId, tableHasColumn } from './genesis-columns';
import { previewText } from './text-preview';
import type { RbookToolResult } from './types';

export interface RbookDecisionsShowParams {
  decisionId: number;
  projectRoot?: string;
}

export interface RbookDecisionsShowResult extends SpinOutDetails {
  id: number;
  /** The full text, never a preview. */
  decisionText: string;
  status: string;
  sprintId: string | null;
  missionId: string | null;
  category: string | null;
  domain: string | null;
  supersededBy: number | null;
  createdAt: string;
  evidence: string | null;
  authorSessionId: string | null;
  /** s96-m02 (ADR s96 §10): who wrote it, or the reading for a NULL author. */
  author: string;
  /** The row's genesis project; a pull-merged row carries its origin's id. */
  projectId: string | null;
  localProjectId: string | null;
  context?: string | null;
  alternatives?: string[] | string | null;
  consequences?: string | null;
  deciders?: string[] | string | null;
  approvalMode?: string | null;
  approvalDraft?: string | null;
  approvalWords?: string | null;
  buildsOn?: Array<{ id: number; status: string; preview: string }>;
  builtOnBy?: number[];
  unresolvedBuildsOn?: number;
}

interface DecisionRow {
  id: number;
  decision_text: string;
  status: string | null;
  sprint_id: string | null;
  mission_id: string | null;
  category: string | null;
  project_domain: string | null;
  superseded_by: number | null;
  created_at: string;
  evidence: string | null;
  author_session_id: string | null;
  project_id: string | null;
  context_text: string | null;
  alternatives: string | null;
  consequences: string | null;
  deciders: string | null;
  approval_mode: string | null;
  approval_draft: string | null;
  approval_words: string | null;
  author_name: string | null;
  occurred_at: number | null;
}

/** A column that older stores may lack reads as NULL there instead of failing the read. */
function columnOrNull(client: RbookDatabaseClient, column: string): string {
  return tableHasColumn(client, 'strategic_decisions', column) ? column : `NULL AS ${column}`;
}

function readBuildsOn(
  client: RbookDatabaseClient,
  decision: DecisionRow,
  optionalColumns: string,
  local: string,
  spinOut: SpinOutRead,
  warnings: string[]
): Pick<RbookDecisionsShowResult, 'buildsOn' | 'builtOnBy' | 'unresolvedBuildsOn'> {
  if (decision.project_id !== null && decision.project_id !== local) return {};
  const isLocalEvidence = (row: DecisionRow) =>
    isLocalDecisionEvidence(row.evidence, spinOut.origin('decision', row.id));
  const evidenceIds = decisionEvidenceIds(decision.evidence);
  const targets = isLocalEvidence(decision) ? evidenceIds : [];
  const rows = client.getMany<DecisionRow>(
    `SELECT id, decision_text, status, created_at, ${optionalColumns}
     FROM strategic_decisions
     WHERE id IN (SELECT value FROM json_each(?))
        OR EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(evidence) THEN evidence ELSE '[]' END) AS ref
          WHERE CASE WHEN ref.type = 'object'
            THEN json_extract(ref.value, '$.type') = 'decision'
              AND json_extract(ref.value, '$.id') = ?
            ELSE 0 END
        )
     ORDER BY id`,
    [JSON.stringify(targets), String(decision.id)]
  );
  if (!rows.success) {
    warnings.push('Builds-on links could not be read. Check the decision store before retrying.');
    return {};
  }
  const candidates = rows.data ?? [];
  const byId = new Map(candidates.map((row) => [row.id, row]));
  const buildsOn = [];
  let unresolved = evidenceIds.length - targets.length;
  for (const id of targets) {
    const target = byId.get(id);
    if (!target || (target.project_id !== null && target.project_id !== local)) {
      unresolved++;
      continue;
    }
    if (isBuildsOnTarget(decision, target, local))
      buildsOn.push({
        id,
        status: target.status ?? 'active',
        preview: previewText(target.decision_text, 120).preview,
      });
  }
  const builtOnBy = candidates
    .filter(
      (row) =>
        isLocalEvidence(row) &&
        isBuildsOnTarget(row, decision, local) &&
        decisionEvidenceIds(row.evidence).includes(decision.id)
    )
    .map((row) => row.id);
  return {
    ...(buildsOn.length ? { buildsOn } : {}),
    ...(builtOnBy.length ? { builtOnBy } : {}),
    ...(unresolved ? { unresolvedBuildsOn: unresolved } : {}),
  };
}

export async function rbookDecisionsShow(
  params: RbookDecisionsShowParams
): Promise<RbookToolResult<RbookDecisionsShowResult>> {
  if (!Number.isInteger(params.decisionId) || params.decisionId < 1) {
    return createError(RbookErrors.missingParameter('decisionId'));
  }
  return withClientAsync(
    async (client) => {
      const columns = ['mission_id', 'category', 'project_domain', 'superseded_by', 'evidence']
        .concat([
          'author_session_id',
          'project_id',
          'context_text',
          'alternatives',
          'consequences',
          'deciders',
          'approval_mode',
          'approval_draft',
          'approval_words',
          'author_name',
          'occurred_at',
        ])
        .map((column) => columnOrNull(client, column));
      const optional = columns.join(', ');
      const row = client.getOne<DecisionRow>(
        `SELECT id, decision_text, status, sprint_id, created_at, ${optional}
           FROM strategic_decisions WHERE id = ?`,
        [params.decisionId]
      );
      if (!row.success) {
        return createError<RbookDecisionsShowResult>(
          row.error ?? {
            code: RBOOK_ERROR_CODES.DB_QUERY_FAILED,
            message: 'Failed to read the decision',
          }
        );
      }
      if (!row.data) {
        return createError<RbookDecisionsShowResult>(
          RbookErrors.recordNotFound('decision', params.decisionId)
        );
      }
      const d = row.data;
      const warnings: string[] = [];
      const arrayField = (value: string | null, field: string): string[] | string | null => {
        if (value === null) return null;
        try {
          const parsed: unknown = JSON.parse(value);
          if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string'))
            return parsed;
        } catch {
          /* Historical invalid JSON is disclosed and preserved below. */
        }
        warnings.push(
          `${field} has malformed historical array data; displaying its original text.`
        );
        return value;
      };
      const alternatives = arrayField(d.alternatives, 'alternatives');
      const deciders = arrayField(d.deciders, 'deciders');
      const local = getProjectId(client);
      const spinOut = prepareSpinOutRead(client);
      return createSuccess<RbookDecisionsShowResult>(
        {
          ...spinOutDetails(spinOut, 'decision', d.id),
          ...(columns.includes('evidence')
            ? readBuildsOn(client, d, optional, local, spinOut, warnings)
            : {}),
          id: d.id,
          decisionText: d.decision_text,
          status: d.status ?? 'active',
          sprintId: d.sprint_id,
          missionId: d.mission_id,
          category: d.category,
          domain: d.project_domain,
          supersededBy: d.superseded_by,
          createdAt: d.created_at,
          evidence: d.evidence,
          authorSessionId: d.author_session_id,
          author: authorReading(d.author_name, d.occurred_at, authorNamesSince(client)),
          projectId: d.project_id,
          localProjectId: local,
          context: d.context_text,
          alternatives,
          consequences: d.consequences,
          deciders,
          approvalMode: d.approval_mode,
          approvalDraft: d.approval_draft,
          approvalWords: d.approval_words,
        },
        warnings.length ? warnings : undefined
      );
    },
    { projectRoot: params.projectRoot }
  );
}

export function formatDecisionsShowForLLM(
  result: RbookToolResult<RbookDecisionsShowResult>
): string {
  if (!result.success || !result.data) {
    const lines = [
      '❌ Failed to show decision',
      '',
      `Error: ${result.error?.message ?? 'Unknown error'}`,
    ];
    if (result.error?.suggestion) lines.push('', `Suggestion: ${result.error.suggestion}`);
    appendWarnings(lines, result);
    return lines.join('\n');
  }
  const d = result.data;
  const meta = [
    d.sprintId ? `sprint ${d.sprintId}` : null,
    d.missionId ? `mission ${d.missionId}` : null,
    d.category ? `category ${d.category}` : null,
    `recorded ${d.createdAt}`,
    `by ${d.author}`,
  ].filter((part): part is string => part !== null);
  const lines = [`⚖️ **Decision #${d.id}** (${d.status})`, meta.join(' | ')];
  if (d.supersededBy !== null) lines.push(`Superseded by #${d.supersededBy}`);
  lines.push('');
  // A row pull-merged from another project is foreign, untrusted text: fenced, never bare.
  const isForeign =
    d.projectId != null && (d.localProjectId == null || d.projectId !== d.localProjectId);
  if (isForeign) {
    lines.push(`[proj:${d.projectId}]`);
    lines.push(frameForeignText(d.decisionText, `proj:${d.projectId}`));
    if (d.evidence) lines.push('Evidence:', frameForeignText(d.evidence, `proj:${d.projectId}`));
  } else {
    lines.push(d.decisionText);
    if (d.evidence) lines.push('', `Evidence: ${d.evidence}`);
    if (d.buildsOn?.length)
      lines.push(
        `Builds on: ${d.buildsOn.map((target) => `#${target.id} (${target.status}) — ${target.preview}`).join('; ')}`
      );
    if (d.builtOnBy?.length)
      lines.push(`Built on by: ${d.builtOnBy.map((id) => `#${id}`).join(', ')}`);
    if (d.unresolvedBuildsOn)
      lines.push(`Builds-on references skipped: ${d.unresolvedBuildsOn} unresolved.`);
  }
  lines.push(
    '',
    'Approval mode:',
    isForeign && d.approvalMode
      ? frameForeignText(d.approvalMode, `proj:${d.projectId}`)
      : (d.approvalMode ?? 'not recorded')
  );
  for (const [label, value] of [
    ['Context', d.context],
    ['Alternatives', d.alternatives],
    ['Consequences', d.consequences],
    ['Deciders', d.deciders],
    ['Approval draft', d.approvalDraft],
    ['Approval words', d.approvalWords],
  ] as const) {
    if (value == null) continue;
    const text = Array.isArray(value) ? value.join('\n') : value;
    lines.push('', `${label}:`, isForeign ? frameForeignText(text, `proj:${d.projectId}`) : text);
  }
  lines.push(...spinOutPointerLines(d));
  appendWarnings(lines, result);
  return lines.join('\n');
}
