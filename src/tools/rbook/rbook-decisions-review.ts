// ABOUTME: Returns a read-only, paged review of due decisions and learnings, oldest due first.
// ABOUTME: Shows citations and mission state, with commands to read and reaffirm each row.

import { withClientValidated } from './client';
import { frameInlineIfForeign } from '../../intelligence/provenance-frame';
import { oneLine } from '../../utils/one-line';
import type { RbookToolResult } from './types';
import {
  reviewDecisionStaleness,
  STALENESS_COUNTING_RULE,
  type DecisionReviewResult,
  type ReviewLearningDetail,
  type StaleDecisionDetail,
} from './staleness-detection';
import { buildUntaggedDecisionAdvisory } from './untagged-advisory';
import { appendWarnings } from './format-warnings';
import {
  callText,
  nextPageCall,
  pageFacts,
  pageRequest,
  REREAD_AFTER_ACTING,
  shownLine,
} from './answer-page';

/**
 * s106-m03: a registered store's review was 258,332 characters, every candidate on one answer,
 * and 10 of each list still 20,128. A page holds pageSize decisions and pageSize learnings; every
 * count covers all of them.
 */
export const REVIEW_PAGE_SIZE = 8;

interface ReviewCommands {
  showCall: string;
  reaffirmCall: string;
}

export interface RbookDecisionsReviewResult extends Omit<DecisionReviewResult, 'warnings'> {
  decisions: (StaleDecisionDetail & ReviewCommands)[];
  learnings: (ReviewLearningDetail & ReviewCommands)[];
  /** Decisions needing attention in all, including optional extra records. */
  decisionCount: number;
  /** Learnings needing review in all, including optional extra records. */
  learningCount: number;
  /** Every candidate decision by its suggested action, not only this page's. */
  countsByAction: Record<StaleDecisionDetail['suggestedAction'] | 'archive', number>;
  page: number;
  pageSize: number;
  hasMore: boolean;
  nextPage: number | null;
  /** The call that reads the next page, or null on the last page. */
  nextPageCall: string | null;
  /** While a page follows: archiving or confirming moves the later rows up; re-read first. */
  pageNote: string | null;
}

export interface RbookDecisionsReviewParams {
  /** Add approaching decisions and records marked stale to the due set (default true). */
  includeApproaching?: boolean;
  /** s106-m03: page of decisions and learnings, 1-based */
  page?: number;
  /** s106-m03: decisions and learnings per page (default REVIEW_PAGE_SIZE) */
  pageSize?: number;
  /** Optional project root */
  projectRoot?: string;
}

export async function rbookDecisionsReview(
  params: RbookDecisionsReviewParams
): Promise<RbookToolResult<RbookDecisionsReviewResult>> {
  return withClientValidated(
    (client) => {
      // The due IDs and their details come from the same SQLite read snapshot.
      const read = client.transaction(() =>
        reviewDecisionStaleness(client, { includeApproaching: params.includeApproaching })
      );
      if (!read.success || !read.data) return { success: false as const, error: read.error };
      const { warnings, ...result } = read.data;
      const untagged = buildUntaggedDecisionAdvisory(client);
      if (untagged) warnings.push(untagged);

      const request = pageRequest(params.page, params.pageSize, REVIEW_PAGE_SIZE);
      const longest = Math.max(result.decisions.length, result.learnings.length);
      const facts = pageFacts(
        request,
        Math.min(request.pageSize, Math.max(0, longest - request.offset)),
        longest
      );
      // Keep the legacy count key while age-based archive suggestions are gone.
      const countsByAction = { archive: 0, reaffirm: 0, review: 0, confirm: 0 };
      for (const decision of result.decisions) countsByAction[decision.suggestedAction] += 1;
      const slice = <T>(rows: readonly T[]): T[] =>
        rows.slice(request.offset, request.offset + request.pageSize);
      const commands = (
        tool: 'rbook_decisions' | 'rbook_learnings',
        id: number
      ): ReviewCommands => {
        const idKey = tool === 'rbook_decisions' ? 'decisionId' : 'learningId';
        const idArgs = { [idKey]: id, projectRoot: params.projectRoot };
        return {
          showCall: callText(tool, { action: 'show', ...idArgs }),
          reaffirmCall: callText(tool, { action: 'reaffirm', ...idArgs }),
        };
      };

      return {
        success: true as const,
        data: {
          ...result,
          decisions: slice(result.decisions).map((row) => ({
            ...row,
            ...commands('rbook_decisions', row.id),
          })),
          learnings: slice(result.learnings).map((row) => ({
            ...row,
            ...commands('rbook_learnings', row.id),
          })),
          decisionCount: result.decisions.length,
          learningCount: result.learnings.length,
          countsByAction,
          page: facts.page,
          pageSize: facts.pageSize,
          hasMore: facts.hasMore,
          nextPage: facts.nextPage,
          nextPageCall: nextPageCall(facts.nextPage, 'rbook_decisions', {
            action: 'review',
            includeApproaching: params.includeApproaching,
            pageSize: params.pageSize,
            projectRoot: params.projectRoot,
          }),
          pageNote: facts.nextPage === null ? null : REREAD_AFTER_ACTING,
        },
        ...(warnings.length ? { warnings } : {}),
      };
    },
    { projectRoot: params.projectRoot }
  );
}

export function formatDecisionsReviewForLLM(
  result: RbookToolResult<RbookDecisionsReviewResult>
): string {
  if (!result.success || !result.data) {
    const error = result.error;
    return [
      '❌ Failed to review decisions',
      '',
      `Error: ${error?.message ?? 'Unknown error'}`,
      error?.suggestion ? `Suggestion: ${error.suggestion}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const data = result.data;
  const lines = [
    '📋 **Decision Lifecycle Review**',
    '',
    `Active: ${data.totalActive} | Stored stale: ${data.totalStale} | Threshold: ${data.threshold} closed sprints | Current Sprint: ${data.currentSprintNumber ?? 'unknown'}`,
    `Due for review: ${data.dueDecisionCount} decision(s), ${data.dueLearningCount} learning(s).`,
    STALENESS_COUNTING_RULE,
  ];

  if (data.decisionCount === 0 && data.learningCount === 0) {
    if (!result.warnings?.length) lines.push('', '✅ No decisions or learnings need attention.');
    appendWarnings(lines, result);
    return lines.join('\n');
  }

  const mark = (fact: boolean | null): string => (fact === null ? 'unknown' : fact ? 'yes' : 'no');
  const addRows = (
    noun: 'decisions' | 'learnings',
    rows: RbookDecisionsReviewResult[typeof noun],
    totalCount: number
  ): void => {
    if (!totalCount) return;
    const page = shownLine(
      { page: data.page, pageSize: data.pageSize, totalCount },
      rows.length,
      noun
    );
    lines.push('', page);
    for (const row of rows) {
      const mission = row.missionId
        ? `${oneLine(row.missionId)} (${oneLine(row.missionStatus ?? 'state unknown')})`
        : 'none';
      const age = row.sprintAge === null ? 'age unknown' : `${row.sprintAge} closed sprints`;
      const evidence = 'hasEvidence' in row ? `, evidence=${mark(row.hasEvidence)}` : '';
      const label = row.due ? 'due' : row.status === 'stale' ? 'stored stale' : 'additional review';
      const description = `[${oneLine(row.sprintId ?? 'no sprint')}] ${label}, ${age}, mission ${mission}, cited=${mark(row.cited)}, cites=${mark(row.cites)}${evidence} — ${row.text}`;
      const details = frameInlineIfForeign(
        description.replace(/\r\n?|\u2028|\u2029/g, '\n'),
        row.projectId,
        data.localProjectId
      );
      lines.push(
        `  #${row.id} ${details}`,
        `    Read in full: ${row.showCall}`,
        `    If it still holds: ${row.reaffirmCall}`
      );
    }
  };

  addRows('decisions', data.decisions, data.decisionCount);
  addRows('learnings', data.learnings, data.learningCount);
  if (data.nextPageCall) lines.push('', `Next page: ${data.nextPageCall}.`);
  if (data.pageNote) lines.push(data.pageNote);
  appendWarnings(lines, result);
  return lines.join('\n');
}
