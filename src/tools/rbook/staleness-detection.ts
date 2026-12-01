// ABOUTME: One read-time clock for decisions and learnings due for review.
// ABOUTME: Provides review facts and preserves the older flagger's first-write repair receipt.

/**
 * Staleness, computed when read (s93-m11; operator Q10, decision #1182).
 *
 * Reasonbook never changes a decision's or a learning's status on its own. A record's age is computed
 * when it is read and shown beside its stored status with a suggestion to review it; it is never
 * written back as status='stale'. A status changes only through an explicit act: supersede,
 * archive, or an explicit status update, which stamps `last_reviewed_at`.
 *
 * s97-m13 (#703): the age counts sprints that closed, by close time ({@link STALENESS_COUNTING_RULE}).
 * Until then it subtracted sprint labels, and labels are names: this store ran sprint-99 before
 * sprint-96, so every row read three sprints older than the sprints that had closed.
 *
 * Until 3.3.0 the session opener ran a flagger here that wrote status='stale' on every call, on a
 * clock that counted Planned sprints (so it ran ahead while the next sprints were seeded) and under
 * the read-only review role too. {@link repairFlaggerStaleness} restores the rows that flagger
 * could have written, at a process's first write (first-write-maintenance.ts).
 *
 * @module tools/rbook/staleness-detection
 */

import { getSetting } from '../../intelligence/legacy-compat';
import type { RbookDatabaseClient } from './client';
import { sprintIdOrderSql } from './sprint-ordering';
import { SPRINT_OPEN_STATUSES, statusInSql } from './terminal-status';
import { previewText } from './text-preview';
import { readRecordLinks } from './record-link-reader';
import { checkWrite } from './write-guard';

/**
 * Default review age in sprints.
 *
 * Sprint 61 m02 raised it from 10 to 20. Override at runtime with
 * `RBOOK_STALENESS_THRESHOLD_SPRINTS`. Tests import this constant rather than hard-coding 20.
 */
export const DEFAULT_STALENESS_THRESHOLD = 20;
const STALENESS_THRESHOLD_ENV = 'RBOOK_STALENESS_THRESHOLD_SPRINTS';

/** Elapsed days after a review before a row can be due again, independent of the close threshold. */
export const STALENESS_REVIEW_WINDOW_DAYS = 280;

/**
 * The lowest threshold any shipped flagger used (10, before Sprint 61). A row in a sprint more
 * recent than the highest sprint minus this could not have been flagged by any shipped version.
 */
export const FLAGGER_MIN_THRESHOLD = 10;

/**
 * The sprints that have happened: Completed sprints and the open one, matched case-insensitively.
 * A Planned sprint has not happened yet. The review age counts only the closes among them
 * ({@link STALENESS_COUNTING_RULE}).
 */
export const SPRINT_CLOCK_STATUSES = [...SPRINT_OPEN_STATUSES, 'Completed'] as const;

/** SQL predicate over a sprints row's status: true for a sprint that has happened. */
export function sprintCountsOnClockSql(statusExpr = 'status'): string {
  return statusInSql(statusExpr, SPRINT_CLOCK_STATUSES);
}

/**
 * s97-m13 (#703, decision #1038's rule: the counting rule beside the number). Published wherever a
 * review age or a due count is shown.
 */
export const STALENESS_COUNTING_RULE =
  "review age = sprints marked Completed (case-insensitive) with a recorded end_date at or before the read instant and after the close of the row's own sprint, or after its created_at when that sprint has no qualifying close. Sprint labels never count, so a sprint run out of label order adds one close; a Planned sprint, a Completed sprint with no recorded end_date and a close dated in the future count as none. " +
  `Due = active rows made by the read instant with at least the threshold number of closes and no review within the prior ${STALENESS_REVIEW_WINDOW_DAYS} days (including the cutoff), excluding evergreen learnings and decisions with evidence or a supersession pointing to them`;

/** SQLite also accepts relative expressions and bare Julian numbers, which are not stored times. */
function storedJulianDay(column: string): string {
  return `CASE WHEN ltrim(${column}, '-') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN julianday(${column}) END`;
}

/** A Completed sprint whose recorded end_date, its actual close time, is at or before the read. */
function closedSql(alias: string, asOf = "julianday('now')", checkpoint?: string): string {
  const predicate = `${statusInSql(`${alias}.status`, ['Completed'])} AND ${storedJulianDay(`${alias}.end_date`)} <= ${asOf}`;
  return checkpoint ? `CASE WHEN ${checkpoint} THEN ${predicate} END` : predicate;
}

function reviewAnchorSql(
  table: string,
  hasSprintId: boolean,
  asOf?: string,
  checkpoint?: string
): string {
  const created = storedJulianDay(`${table}.created_at`);
  if (!hasSprintId) return created;
  const ownClose = `(SELECT julianday(o.end_date) FROM sprints o WHERE o.id = ${table}.sprint_id AND ${closedSql('o', asOf, checkpoint)})`;
  return `COALESCE(${ownClose}, ${created})`;
}

function closesSinceAnchorSql(anchor: string, asOf?: string, checkpoint?: string): string {
  return `(SELECT COUNT(*) FROM sprints c WHERE ${closedSql('c', asOf, checkpoint)} AND julianday(c.end_date) > ${anchor})`;
}

/**
 * The review age of the current row of `table`, a correlated subquery: the closes after its own
 * sprint's close, or after the row was made while that sprint is open or when it names none. A
 * store whose sprints carry no end_date column records no close, so every age there reads 0
 * (every shipped schema has had the column since its first).
 */
function closesSinceSql(
  client: RbookDatabaseClient,
  table: string,
  hasSprintId: boolean,
  asOf?: string
): string {
  const columns = getTableColumns(client, 'sprints');
  if (!columns.has('end_date') || !columns.has('status')) return '0';
  return closesSinceAnchorSql(reviewAnchorSql(table, hasSprintId && columns.has('id'), asOf), asOf);
}

/**
 * Staleness as read: stored status counts beside computed review ages. Nothing here writes.
 */
export interface StalenessRead {
  /** Decisions whose stored status is 'stale' (set explicitly, or left by an older server). */
  storedStaleDecisions: number;
  /** Learnings (not evergreen) whose stored status is 'stale'. */
  storedStaleLearnings: number;
  /** Active decisions at or past the review age, computed now. */
  dueDecisions: number;
  /** Active learnings (not evergreen) at or past the review age, computed now. */
  dueLearnings: number;
  /** The review age in sprints closed. */
  threshold: number;
  /** How the age is counted ({@link STALENESS_COUNTING_RULE}). */
  countingRule: string;
  /** Reads that failed, so a zero is never mistaken for a clean count. */
  warnings: string[];
}

/**
 * Compute staleness for the opener and the context view. Read-only: it runs no migration and
 * writes no row, under any role. Rows the review age applies to: active, at or past the review age
 * ({@link STALENESS_COUNTING_RULE}), never reviewed since the review window opened, without evidence
 * and not the target of a supersession (decisions), and not evergreen (learnings).
 */
export function readStaleness(
  client: RbookDatabaseClient,
  options?: { threshold?: number; nowMs?: number }
): StalenessRead {
  const due = readDueForReview(client, options);
  const warnings = [...due.warnings];
  if (due.unavailableReason) warnings.push(`Due review unavailable: ${due.unavailableReason}.`);

  const storedStaleDecisions = countRows(
    client,
    'strategic_decisions',
    "status = 'stale'",
    warnings
  );
  const learningColumns = getTableColumns(client, 'learnings', warnings);
  const notEvergreen = learningColumns.has('evergreen') ? ' AND COALESCE(evergreen, 0) = 0' : '';
  const storedStaleLearnings = countRows(
    client,
    'learnings',
    `status = 'stale'${notEvergreen}`,
    warnings
  );

  return {
    storedStaleDecisions,
    storedStaleLearnings,
    dueDecisions: due.decisions.length,
    dueLearnings: due.learnings.length,
    threshold: due.threshold,
    countingRule: STALENESS_COUNTING_RULE,
    warnings,
  };
}

/**
 * One line for the opener: the review suggestion, with the stored stale count when there is one.
 * Null when there is nothing to review.
 */
export function stalenessAdvisory(read: StalenessRead): string | null {
  const due = read.dueDecisions + read.dueLearnings;
  const stored = read.storedStaleDecisions + read.storedStaleLearnings;
  if (due === 0 && stored === 0) return null;
  const parts: string[] = [];
  if (due > 0) {
    parts.push(
      `${read.dueDecisions} active decision(s) and ${read.dueLearnings} learning(s) are ${read.threshold}+ sprints old with no review`
    );
  }
  if (stored > 0) {
    parts.push(
      `${read.storedStaleDecisions} decision(s) and ${read.storedStaleLearnings} learning(s) are marked stale`
    );
  }
  return (
    `${parts.join('; ')}. Nothing changes their status on its own: ` +
    'run rbook_decisions(action="review") to see each decision and learning with its age and a ' +
    'suggested action.'
  );
}

interface DueRow {
  readonly id: number;
  readonly sprintAge: number;
  /** Julian day of the close or creation that starts the review clock. */
  readonly anchor: number;
}

type DueReader = Pick<RbookDatabaseClient, 'getMany'>;

export const RECALL_DUE_CHECKPOINT = 'rbook_recall_due_checkpoint';

interface DueReviewRead {
  readonly decisions: DueRow[];
  readonly learnings: DueRow[];
  readonly threshold: number;
  readonly warnings: string[];
  readonly undated: number;
  readonly unavailableReason?: string;
}

/**
 * The shared due set, ranked per record type by oldest review anchor then id. The signals can
 * ask for it at the start of their reporting window as well as at the current read instant.
 */
export function readDueForReview(
  client: DueReader,
  options?: {
    threshold?: number;
    nowMs?: number;
    /** Limit recall's optional read to decisions it already selected. */
    decisionIds?: readonly number[];
    /** The raw recall connection registered a bounded SQL checkpoint before calling. */
    checkDeadline?: true;
  }
): DueReviewRead {
  const threshold = resolveThreshold(options?.threshold);
  const nowMs = options?.nowMs ?? Date.now();
  const decisionIds = options?.decisionIds;
  const checkpoint = options?.checkDeadline ? `${RECALL_DUE_CHECKPOINT}()` : undefined;
  const params = {
    minimumAge: Math.min(Math.ceil(threshold), Number.MAX_SAFE_INTEGER),
    asOf: julianDay(nowMs),
    cutoff: reviewCutoffJulianDay(nowMs),
    ...(decisionIds ? { decisionIds: JSON.stringify(decisionIds) } : {}),
  };
  const warnings: string[] = [];
  const decisionColumns = getTableColumns(client, 'strategic_decisions', warnings);
  const learningColumns = decisionIds
    ? new Set<string>()
    : getTableColumns(client, 'learnings', warnings);
  const sprintColumns = getTableColumns(client, 'sprints', warnings);
  const readable = (columns: Set<string>) => columns.has('status') && columns.has('created_at');
  const unavailableReason =
    !readable(decisionColumns) && !readable(learningColumns)
      ? 'no decisions or learnings with status and created_at'
      : !sprintColumns.has('status') || !sprintColumns.has('end_date')
        ? 'no sprints table with status and end_date columns'
        : undefined;
  if (unavailableReason) {
    return { decisions: [], learnings: [], threshold, warnings, undated: 0, unavailableReason };
  }

  let undated = 0;
  const asOf = '@asOf';
  // An anchor is old enough exactly when it precedes the threshold-th newest close. Find that
  // close once per query, then compute the age only for due rows.
  const latestDueAnchor = `(
    SELECT julianday(s.end_date)
      FROM sprints s WHERE ${closedSql('s', asOf, checkpoint)}
     ORDER BY julianday(s.end_date) DESC
     LIMIT 1 OFFSET (@minimumAge - 1)
  )`;
  const readRows = (table: 'strategic_decisions' | 'learnings', columns: Set<string>): DueRow[] => {
    if (!readable(columns)) return [];
    const created = storedJulianDay('created_at');
    const clauses = ["status = 'active'", `(${created} IS NULL OR ${created} <= ${asOf})`];
    if (decisionIds) clauses.push('id IN (SELECT value FROM json_each(@decisionIds))');
    if (columns.has('last_reviewed_at')) {
      clauses.push(
        `(last_reviewed_at IS NULL OR ${storedJulianDay('last_reviewed_at')} < @cutoff)`
      );
    }
    if (table === 'strategic_decisions') {
      if (columns.has('superseded_by')) {
        // Recall's bounded read still checks whether any decision points at the candidate.
        // Visit the deadline guard even on rows where the pointer is NULL.
        const hasSuccessor = checkpoint
          ? `CASE WHEN ${checkpoint} THEN superseded_by IS NOT NULL END`
          : 'superseded_by IS NOT NULL';
        clauses.push(
          `id NOT IN (SELECT superseded_by FROM strategic_decisions WHERE ${hasSuccessor})`
        );
      }
      if (columns.has('evidence')) {
        clauses.push("(evidence IS NULL OR evidence = '[]' OR evidence = '')");
      }
    } else if (columns.has('evergreen')) {
      clauses.push('COALESCE(evergreen, 0) = 0');
    }

    const result = client.getMany<{ id: number; anchor: number | null; sprintAge: number }>(
      `WITH candidates AS (
         SELECT id, ${reviewAnchorSql(table, columns.has('sprint_id') && sprintColumns.has('id'), asOf, checkpoint)} AS anchor
           FROM ${table}
          WHERE ${clauses.join(' AND ')}
       )
       SELECT id, anchor, ${closesSinceAnchorSql('anchor', asOf, checkpoint)} AS sprintAge
         FROM candidates
        WHERE anchor IS NULL OR anchor < ${latestDueAnchor}
        ORDER BY anchor, id`,
      params
    );
    if (!result.success || !result.data) {
      warnings.push(`Due review on ${table} failed: ${result.error?.message ?? 'unknown'}.`);
      return [];
    }
    const due: DueRow[] = [];
    for (const { id, anchor, sprintAge } of result.data) {
      if (anchor === null) undated += 1;
      else due.push({ id, anchor, sprintAge });
    }
    return due;
  };

  const decisions = readRows('strategic_decisions', decisionColumns);
  const learnings = readRows('learnings', learningColumns);
  return { decisions, learnings, threshold, warnings, undated };
}

interface ReviewRecordDetail {
  id: number;
  /** A preview of at most 300 characters; show reads the row in full. */
  text: string;
  status: string;
  projectId: string | null;
  sprintId: string | null;
  missionId: string | null;
  missionStatus: string | null;
  /** A failed citation read reports null, with the reason in warnings. */
  cited: boolean | null;
  cites: boolean | null;
  /** True when counted by the shared due rule. */
  due: boolean;
}

/** Per-decision staleness detail with review facts. */
export interface StaleDecisionDetail extends ReviewRecordDetail {
  truncated: boolean;
  fullLength: number;
  /** Sprints closed since ({@link STALENESS_COUNTING_RULE}) */
  sprintAge: number;
  stalenessScore: number;
  category: string | null;
  hasEvidence: boolean;
  /** Whether this decision is referenced by a supersession chain. */
  isReferenced: boolean;
  suggestedAction: 'reaffirm' | 'review' | 'confirm';
  suggestedReason: string;
}

export interface ReviewLearningDetail extends ReviewRecordDetail {
  sprintAge: number | null;
  suggestedAction: 'reaffirm' | 'review';
  suggestedReason: string;
}

export interface DecisionReviewResult {
  /** Due decisions and learnings oldest first, followed by optional extra rows. */
  decisions: StaleDecisionDetail[];
  learnings: ReviewLearningDetail[];
  dueDecisionCount: number;
  dueLearningCount: number;
  totalActive: number;
  totalStale: number;
  /** The open sprint's number, else the number of the sprint that closed last (display only). */
  currentSprintNumber: number | null;
  threshold: number;
  localProjectId: string | null;
  warnings: string[];
}

/** Read the shared due set first. Approaching decisions and stored-stale rows are optional. */
export function reviewDecisionStaleness(
  client: RbookDatabaseClient,
  options?: { threshold?: number; includeApproaching?: boolean }
): DecisionReviewResult {
  const nowMs = Date.now();
  const due = readDueForReview(client, { threshold: options?.threshold, nowMs });
  const { threshold, warnings } = due;
  if (due.unavailableReason) warnings.push(`Due review unavailable: ${due.unavailableReason}.`);
  const includeApproaching = options?.includeApproaching ?? true;
  const rowOptions = { nowMs, includeApproaching, warnings };
  const decisionRows = reviewRows(client, 'strategic_decisions', due.decisions, rowOptions);
  const learningRows = reviewRows(client, 'learnings', due.learnings, rowOptions);
  const graph = decisionRows.length || learningRows.length ? readRecordLinks(client) : null;
  if (graph) warnings.push(...graph.warnings);
  const localProjectId = graph
    ? client.getOne<{ value: string }>("SELECT value FROM metadata WHERE key = 'project_id'").data
        ?.value || null
    : null;
  const incoming = new Set(graph?.links.map((edge) => `${edge.to_kind}:${edge.to_id}`));
  const outgoing = new Set(graph?.links.map((edge) => `${edge.from_kind}:${edge.from_id}`));
  const evidenceLinks = readReviewEvidenceLinks(client, decisionRows, localProjectId, warnings);
  for (const [from, to] of evidenceLinks ?? []) {
    outgoing.add(`decision:${from}`);
    incoming.add(`decision:${to}`);
  }
  const facts = (kind: 'decision' | 'learning', row: ReviewRecordRow) => {
    const record = `${kind}:${row.id}`;
    const complete = graph?.available && (kind === 'learning' || evidenceLinks !== null);
    const cited = incoming.has(record);
    const cites = outgoing.has(record);
    return {
      id: row.id,
      status: row.status,
      projectId: row.project_id,
      sprintId: row.sprint_id,
      missionId: row.mission_id,
      missionStatus: row.mission_status,
      cited: cited || (complete ? false : null),
      cites: cites || (complete ? false : null),
      due: row.due,
      sprintAge: row.closes,
    };
  };

  const decisions: StaleDecisionDetail[] = [];
  for (const row of decisionRows) {
    const hasEvidence = !!(row.evidence && row.evidence !== '[]');
    const isReferenced = row.is_replacement === 1;
    if (!row.due && row.status === 'active') {
      if (row.closes < Math.max(1, Math.floor(threshold / 2))) continue;
      if (row.closes >= threshold && !hasEvidence && !isReferenced) continue;
    }
    const { preview, truncated, fullLength } = previewText(row.text);
    const suggestedAction = row.due
      ? 'reaffirm'
      : hasEvidence || isReferenced
        ? 'confirm'
        : 'review';
    const suggestedReason = row.due
      ? 'Reaffirm if it still holds'
      : row.status === 'stale'
        ? 'Marked stale'
        : hasEvidence
          ? 'Has evidence references'
          : isReferenced
            ? 'Referenced by supersession chain'
            : `Approaching the review age of ${threshold} closed sprints`;
    decisions.push({
      ...facts('decision', row),
      text: preview,
      truncated,
      fullLength,
      stalenessScore: Math.round(Math.min(row.closes / threshold, 1) * 100) / 100,
      category: row.category,
      hasEvidence,
      isReferenced,
      suggestedAction,
      suggestedReason,
    });
  }
  const learnings = learningRows.map(
    (row): ReviewLearningDetail => ({
      ...facts('learning', row),
      text: previewText(row.text).preview,
      suggestedAction: row.due ? 'reaffirm' : 'review',
      suggestedReason: row.due ? 'Reaffirm if it still holds' : 'Marked stale',
    })
  );

  return {
    decisions,
    learnings,
    dueDecisionCount: due.decisions.length,
    dueLearningCount: due.learnings.length,
    totalActive: countByStatus(client, 'strategic_decisions', 'active'),
    totalStale: countByStatus(client, 'strategic_decisions', 'stale'),
    currentSprintNumber: getCurrentSprintNumber(client),
    threshold,
    localProjectId,
    warnings,
  };
}

interface ReviewRecordRow {
  id: number;
  text: string;
  status: string;
  project_id: string | null;
  sprint_id: string | null;
  mission_id: string | null;
  mission_status: string | null;
  closes: number;
  due: boolean;
  category: string | null;
  evidence: string | null;
  is_replacement: 0 | 1;
}

/** Fetch review facts for the shared due IDs and, if requested, possible additions. */
function reviewRows(
  client: RbookDatabaseClient,
  table: 'strategic_decisions' | 'learnings',
  due: readonly { id: number; sprintAge: number }[],
  options: { nowMs: number; includeApproaching: boolean; warnings: string[] }
): ReviewRecordRow[] {
  if (!due.length && !options.includeApproaching) return [];
  const columns = getTableColumns(client, table);
  const isDecision = table === 'strategic_decisions';
  if (!columns.has('status') || !columns.has('created_at')) return [];
  const missionColumns = getTableColumns(client, 'missions');
  const missionStatus =
    columns.has('mission_id') && missionColumns.has('id') && missionColumns.has('status')
      ? `(SELECT status FROM missions WHERE missions.id = ${table}.mission_id)`
      : 'NULL';
  const age = options.includeApproaching
    ? closesSinceSql(client, table, columns.has('sprint_id'), '@asOf')
    : '0';
  const replacement = columns.has('superseded_by')
    ? `EXISTS (SELECT 1 FROM ${table} s WHERE s.superseded_by = ${table}.id)`
    : '0';
  const dueIds = 'id IN (SELECT value FROM json_each(@due))';
  const notEvergreen = columns.has('evergreen') ? ' AND COALESCE(evergreen, 0) = 0' : '';
  const notRecentlyReviewed = columns.has('last_reviewed_at')
    ? ` AND (last_reviewed_at IS NULL OR ${storedJulianDay('last_reviewed_at')} < @cutoff)`
    : '';
  const textColumn = isDecision ? 'decision_text' : 'content';
  const optional = ['sprint_id', 'mission_id', 'project_id', 'category', 'evidence']
    .map((name) => (columns.has(name) ? name : `NULL AS ${name}`))
    .join(', ');
  const extras = options.includeApproaching
    ? ` OR (status = 'stale'${notEvergreen})${
        isDecision
          ? ` OR (status = 'active' AND ${storedJulianDay('created_at')} <= @asOf${notRecentlyReviewed})`
          : ''
      }`
    : '';
  const rows = client.getMany<Omit<ReviewRecordRow, 'due'>>(
    `SELECT id, ${textColumn} AS text, status, ${optional}, ${age} AS closes,
            ${missionStatus} AS mission_status, ${replacement} AS is_replacement
       FROM ${table} WHERE ${dueIds}${extras} ORDER BY closes DESC, id`,
    {
      due: JSON.stringify(due.map((row) => row.id)),
      asOf: julianDay(options.nowMs),
      cutoff: reviewCutoffJulianDay(options.nowMs),
    }
  );
  if (!rows.success || !rows.data) {
    options.warnings.push(
      `Review details for ${table} could not be read: ${rows.error?.message ?? 'unknown error'}. The rows shown are incomplete.`
    );
    return [];
  }
  const byId = new Map(rows.data.map((row) => [row.id, row]));
  const ordered: ReviewRecordRow[] = [];
  for (const { id, sprintAge } of due) {
    const row = byId.get(id);
    if (row) ordered.push({ ...row, closes: sprintAge, due: true });
    byId.delete(id);
  }
  for (const row of byId.values()) ordered.push({ ...row, due: false });
  return ordered;
}

/** Verified evidence links supplement the canonical textual citation graph. */
function readReviewEvidenceLinks(
  client: RbookDatabaseClient,
  decisions: readonly ReviewRecordRow[],
  localProjectId: string | null,
  warnings: string[]
): Array<readonly [number, number]> | null {
  if (!decisions.length) return [];
  const columns = getTableColumns(client, 'strategic_decisions', warnings);
  if (!columns.has('evidence')) return [];
  // The signals entry point shares this file's SQL rule, not review-only modules.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { buildsOnCandidateIds, readBuildsOnRows } =
    require('./decision-builds-on-ranking') as typeof import('./decision-builds-on-ranking');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isBuildsOnTarget } =
    require('./decision-builds-on') as typeof import('./decision-builds-on');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { clientQuery } =
    require('./record-conflict-marks') as typeof import('./record-conflict-marks');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { prepareSpinOutRead } = require('./spin-out-read') as typeof import('./spin-out-read');
  try {
    const query = clientQuery(client);
    const sourceIds = query<{ id: number }>(
      "SELECT id FROM strategic_decisions WHERE evidence NOT IN ('', '[]')"
    ).map((row) => row.id);
    const sources = readBuildsOnRows(query, columns, sourceIds);
    const spinOut = prepareSpinOutRead(client);
    const visibleIds = new Set(decisions.map((row) => row.id));
    const candidates = sources.flatMap((source) =>
      buildsOnCandidateIds(source, spinOut)
        .filter((id) => visibleIds.has(source.id) || visibleIds.has(id))
        .map((id) => ({ source, id }))
    );
    const targetIds = [...new Set(candidates.map(({ id }) => id))];
    const targets = new Map(
      readBuildsOnRows(query, columns, targetIds).map((row) => [row.id, row])
    );
    const links: Array<readonly [number, number]> = [];
    for (const { source, id } of candidates) {
      const target = targets.get(id);
      if (target && isBuildsOnTarget(source, target, localProjectId ?? ''))
        links.push([source.id, id]);
    }
    return links;
  } catch (error) {
    warnings.push(
      `Decision evidence links could not be read: ${error instanceof Error ? error.message : String(error)}.`
    );
    return null;
  }
}

// ─── The repair ────────────────────────────────────────────────────────────────────────────────

/** The metadata key holding the repair's ledger. */
export const STALENESS_REPAIR_LEDGER_KEY = 'staleness_repair';
/** At most this many ids per table are kept in the ledger; the counts stay whole. */
export const STALENESS_REPAIR_ID_CAP = 500;

export type StaleRowTable = 'decisions' | 'learnings';

/** Why a stale row was left alone: it does not have the shape the flagger wrote. */
export type LeftReason =
  | 'reviewed'
  | 'has evidence'
  | 'supersession target'
  | 'evergreen'
  | 'not a canonical sprint'
  | 'sprint too recent for any flagger';

export interface LeftRow {
  readonly table: StaleRowTable;
  readonly id: number;
  readonly reason: LeftReason;
}

/**
 * What the repair cannot tell apart, written into every ledger (design fork 3: "the receipt says
 * so"). Each case is a 'stale' an older Reasonbook server wrote, either on purpose or on its own, that
 * the repair reads the other way.
 */
export const STALENESS_REPAIR_CANNOT_SEE =
  "An explicit 'stale' that a server before 3.3.0 wrote on a row that is otherwise flagger-shaped " +
  'and unreviewed is restored (those servers did not stamp the review). A row an older server ' +
  'flagged after its review aged out of the 280-day window, or under a RBOOK_STALENESS_THRESHOLD_SPRINTS ' +
  'below 10, is left and listed with the reason that kept it.';

/** The ledger kept in metadata (JSON). Counts are whole; id lists are capped. */
export interface StalenessRepairLedger {
  readonly version: 1;
  /** When the last run that changed something ran (ISO 8601). */
  readonly lastRunAt: string;
  /** When the last run that restored at least one row ran (ISO 8601); what the review reports. */
  readonly lastRestoredAt?: string;
  /** Runs that restored at least one row. */
  readonly runs: number;
  /** Every row any run restored, by table (distinct ids, capped). */
  readonly restored: { readonly decisions: number[]; readonly learnings: number[] };
  /** Rows the last restoring run restored, by table. */
  readonly lastRestoredCount: { readonly decisions: number; readonly learnings: number };
  /** Rows restored over every run, counting a row once per restore. */
  readonly totalRestored: number;
  /** Rows restored again after an earlier run had restored them: an older server re-flagged them. */
  readonly reflaggedRestored: number;
  /** Stale rows the repair leaves, itemized (capped), and how many there are in all. */
  readonly left: LeftRow[];
  readonly leftCount: number;
  /** What the repair cannot tell apart ({@link STALENESS_REPAIR_CANNOT_SEE}). */
  readonly cannotSee: string;
}

export interface StalenessRepairReceipt {
  readonly restoredDecisionIds: number[];
  readonly restoredLearningIds: number[];
  /** Restored rows that a previous run had already restored. */
  readonly reflagged: number;
  readonly left: LeftRow[];
  /** Whether the ledger was written by this run. */
  readonly ledgerWritten: boolean;
  readonly warnings: string[];
}

interface StaleCandidate {
  readonly id: number;
  readonly sprint_id: string | null;
  readonly evidence?: string | null;
  readonly last_reviewed_at?: string | null;
  readonly evergreen?: number | null;
  readonly is_target?: number;
}

/**
 * Restore the rows an automatic flagger could have set to 'stale', and nothing else (s93-m11
 * fork 3; decision #1191). A row is restored to 'active' only when it is ALL of:
 *  - stored as 'stale';
 *  - flagger-shaped: in a canonical `sprint-N` with N at most the highest sprint of any status minus
 *    {@link FLAGGER_MIN_THRESHOLD} (the lowest threshold ever shipped, on the old clock that counted
 *    Planned sprints); with no evidence and not the target of a supersession (decisions); not
 *    evergreen (learnings);
 *  - unreviewed: `last_reviewed_at` is NULL. An explicit status update stamps it, so a row someone
 *    set to 'stale' on purpose with this version is never restored.
 * Restored rows get no review stamp, so their computed age stays honest.
 *
 * WHAT IT CANNOT SEE is written into every ledger ({@link STALENESS_REPAIR_CANNOT_SEE}).
 *
 * Runs in one IMMEDIATE transaction. Writes the ledger only when it restored a row or the set of
 * rows it leaves changed, so a store with nothing to repair, and no ledger to bring current, is
 * not written at all.
 */
export function repairFlaggerStaleness(
  client: RbookDatabaseClient,
  nowIso: string = new Date().toISOString()
): StalenessRepairReceipt {
  const warnings: string[] = [];
  const empty: StalenessRepairReceipt = {
    restoredDecisionIds: [],
    restoredLearningIds: [],
    reflagged: 0,
    left: [],
    ledgerWritten: false,
    warnings,
  };

  // s96-m03 (ADR s96 §6): a shared record skips the restore; its status changes are recorded.
  // Signals use the due rule without loading the replica writer and its project registry.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isSharedStore } = require('./replica-identity') as typeof import('./replica-identity');
  if (isSharedStore(client)) return empty;
  const decisionColumns = getTableColumns(client, 'strategic_decisions');
  const learningColumns = getTableColumns(client, 'learnings');
  if (!decisionColumns.has('status') && !learningColumns.has('status')) return empty;

  // Fast path, outside any transaction: most stores hold no stale row at all.
  const anyStale = client.getOne<{ n: number }>(
    `SELECT ${decisionColumns.has('status') ? "(SELECT COUNT(*) FROM strategic_decisions WHERE status = 'stale')" : '0'}
          + ${learningColumns.has('status') ? "(SELECT COUNT(*) FROM learnings WHERE status = 'stale')" : '0'} AS n`,
    []
  );
  if (!anyStale.success) {
    warnings.push(`Staleness repair skipped: ${anyStale.error?.message ?? 'the count failed'}`);
    return empty;
  }
  if ((anyStale.data?.n ?? 0) === 0) {
    // Nothing stale. A ledger that still lists rows it left (since restored or archived by hand)
    // is brought current, so it never names a row that is no longer stale.
    const previous = readStalenessRepairLedger(client);
    if (previous && previous.leftCount > 0) {
      const current: StalenessRepairLedger = {
        ...previous,
        lastRunAt: nowIso,
        left: [],
        leftCount: 0,
        cannotSee: STALENESS_REPAIR_CANNOT_SEE,
      };
      const ledgerWritten = writeStalenessRepairLedger(client, current, warnings);
      return { ...empty, ledgerWritten, warnings };
    }
    return empty;
  }

  const highest = getHighestSprintNumberAnyStatus(client);
  const bound = highest === null ? null : highest - FLAGGER_MIN_THRESHOLD;

  // IMMEDIATE: the candidates are re-read under the write lock, so a concurrent writer cannot
  // change a row between its selection and its restore.
  const begin = client.execute('BEGIN IMMEDIATE', []);
  if (!begin.success) {
    warnings.push(`Staleness repair skipped: ${begin.error?.message ?? 'BEGIN failed'}`);
    return empty;
  }
  const rollback = (why: string): StalenessRepairReceipt => {
    client.execute('ROLLBACK', []);
    warnings.push(`Staleness repair rolled back: ${why}`);
    return { ...empty, warnings };
  };

  try {
    const previous = readStalenessRepairLedger(client);
    const decisionCandidates = decisionColumns.has('status')
      ? staleCandidates(client, 'strategic_decisions', decisionColumns)
      : [];
    const learningCandidates = learningColumns.has('status')
      ? staleCandidates(client, 'learnings', learningColumns)
      : [];

    const left: LeftRow[] = [];
    const restoreDecisions: number[] = [];
    const restoreLearnings: number[] = [];
    for (const row of decisionCandidates) {
      const reason = leftReason(row, bound, 'decisions');
      if (reason) left.push({ table: 'decisions', id: row.id, reason });
      else restoreDecisions.push(row.id);
    }
    for (const row of learningCandidates) {
      const reason = leftReason(row, bound, 'learnings');
      if (reason) left.push({ table: 'learnings', id: row.id, reason });
      else restoreLearnings.push(row.id);
    }

    const writeFailures: string[] = [];
    const restoredDecisionIds = restoreRows(
      client,
      'strategic_decisions',
      restoreDecisions,
      writeFailures
    );
    const restoredLearningIds = restoreRows(client, 'learnings', restoreLearnings, writeFailures);
    if (writeFailures.length > 0) return rollback(writeFailures.join('; '));

    const before = new Set([
      ...(previous?.restored.decisions ?? []).map((id) => `d${id}`),
      ...(previous?.restored.learnings ?? []).map((id) => `l${id}`),
    ]);
    const reflagged =
      restoredDecisionIds.filter((id) => before.has(`d${id}`)).length +
      restoredLearningIds.filter((id) => before.has(`l${id}`)).length;
    const union = (prior: readonly number[] = [], now: readonly number[]): number[] =>
      [...new Set([...prior, ...now])].sort((a, b) => a - b).slice(0, STALENESS_REPAIR_ID_CAP);

    const restoredAny = restoredDecisionIds.length + restoredLearningIds.length > 0;
    const leftChanged =
      JSON.stringify(previous?.left ?? []) !==
        JSON.stringify(left.slice(0, STALENESS_REPAIR_ID_CAP)) ||
      (previous?.leftCount ?? 0) !== left.length;
    let ledgerWritten = false;
    const lastRestoredAt = restoredAny ? nowIso : previous?.lastRestoredAt;
    if (restoredAny || leftChanged) {
      const ledger: StalenessRepairLedger = {
        version: 1,
        lastRunAt: nowIso,
        ...(lastRestoredAt ? { lastRestoredAt } : {}),
        runs: (previous?.runs ?? 0) + (restoredAny ? 1 : 0),
        restored: {
          decisions: union(previous?.restored.decisions, restoredDecisionIds),
          learnings: union(previous?.restored.learnings, restoredLearningIds),
        },
        lastRestoredCount: restoredAny
          ? { decisions: restoredDecisionIds.length, learnings: restoredLearningIds.length }
          : (previous?.lastRestoredCount ?? { decisions: 0, learnings: 0 }),
        totalRestored:
          (previous?.totalRestored ?? 0) + restoredDecisionIds.length + restoredLearningIds.length,
        reflaggedRestored: (previous?.reflaggedRestored ?? 0) + reflagged,
        left: left.slice(0, STALENESS_REPAIR_ID_CAP),
        leftCount: left.length,
        cannotSee: STALENESS_REPAIR_CANNOT_SEE,
      };
      const ledgerFailures: string[] = [];
      ledgerWritten = writeStalenessRepairLedger(client, ledger, ledgerFailures);
      // A restore without its ledger could not be reported as re-flagged later: all or nothing.
      if (!ledgerWritten) return rollback(ledgerFailures.join('; '));
    }

    const commit = client.execute('COMMIT', []);
    if (!commit.success) return rollback(commit.error?.message ?? 'COMMIT failed');

    return {
      restoredDecisionIds,
      restoredLearningIds,
      reflagged,
      left,
      ledgerWritten,
      warnings,
    };
  } catch (error) {
    return rollback(error instanceof Error ? error.message : String(error));
  }
}

function staleCandidates(
  client: RbookDatabaseClient,
  table: 'strategic_decisions' | 'learnings',
  columns: Set<string>
): StaleCandidate[] {
  const select = ['id', columns.has('sprint_id') ? 'sprint_id' : 'NULL AS sprint_id'];
  if (columns.has('last_reviewed_at')) select.push('last_reviewed_at');
  if (table === 'strategic_decisions') {
    if (columns.has('evidence')) select.push('evidence');
    select.push(
      columns.has('superseded_by')
        ? '(id IN (SELECT superseded_by FROM strategic_decisions WHERE superseded_by IS NOT NULL)) AS is_target'
        : '0 AS is_target'
    );
  } else if (columns.has('evergreen')) {
    select.push('evergreen');
  }
  const rows = client.getMany<StaleCandidate>(
    `SELECT ${select.join(', ')} FROM ${table} WHERE status = 'stale' ORDER BY id`,
    []
  );
  if (!rows.success) {
    throw new Error(`reading stale ${table} failed: ${rows.error?.message ?? 'unknown'}`);
  }
  return rows.data ?? [];
}

function leftReason(
  row: StaleCandidate,
  bound: number | null,
  table: StaleRowTable
): LeftReason | null {
  if (row.last_reviewed_at != null && row.last_reviewed_at !== '') return 'reviewed';
  const sprintNumber = row.sprint_id ? extractSprintNumber(row.sprint_id) : null;
  if (sprintNumber === null) return 'not a canonical sprint';
  if (bound === null || sprintNumber > bound) return 'sprint too recent for any flagger';
  if (table === 'decisions') {
    if (row.evidence && row.evidence !== '[]' && row.evidence !== '') return 'has evidence';
    if (row.is_target) return 'supersession target';
  } else if (row.evergreen) {
    return 'evergreen';
  }
  return null;
}

function restoreRows(
  client: RbookDatabaseClient,
  table: 'strategic_decisions' | 'learnings',
  ids: number[],
  failures: string[]
): number[] {
  const restored: number[] = [];
  // Literal statements, one per table, so the status-write and enum sweeps can read them.
  const sql =
    table === 'strategic_decisions'
      ? "UPDATE strategic_decisions SET status = 'active' WHERE id = ? AND status = 'stale'"
      : "UPDATE learnings SET status = 'active' WHERE id = ? AND status = 'stale'";
  for (const id of ids) {
    const result = client.execute(sql, [id]);
    if (checkWrite(result, failures, `${table}.status restore (id ${id})`) && result.data) {
      if (result.data.changes === 1) restored.push(id);
    }
  }
  return restored;
}

/** Write the repair's ledger; a failure is recorded in `sink`. */
function writeStalenessRepairLedger(
  client: RbookDatabaseClient,
  ledger: StalenessRepairLedger,
  sink: string[]
): boolean {
  return checkWrite(
    client.execute('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)', [
      STALENESS_REPAIR_LEDGER_KEY,
      JSON.stringify(ledger),
    ]),
    sink,
    `metadata.${STALENESS_REPAIR_LEDGER_KEY}`
  );
}

/** The repair's ledger, or null when none was written (or it does not parse). */
export function readStalenessRepairLedger(
  client: RbookDatabaseClient
): StalenessRepairLedger | null {
  const row = client.getOne<{ value: string }>('SELECT value FROM metadata WHERE key = ?', [
    STALENESS_REPAIR_LEDGER_KEY,
  ]);
  if (!row.success || !row.data?.value) return null;
  try {
    const parsed = JSON.parse(row.data.value) as StalenessRepairLedger;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * For the opener, read-only: how many rows a repair restored are marked stale again with no review
 * stamp. Only an older Reasonbook server writes an unstamped 'stale' (3.3.0 stamps every explicit status
 * update), so a non-zero count means one is still running.
 */
export function countReflaggedSinceRepair(
  client: RbookDatabaseClient
): { count: number; lastRestoredAt: string } | null {
  const ledger = readStalenessRepairLedger(client);
  if (!ledger?.restored) return null;
  const count =
    countIdsStaleUnreviewed(client, 'strategic_decisions', ledger.restored.decisions) +
    countIdsStaleUnreviewed(client, 'learnings', ledger.restored.learnings);
  // A run that only updated the left-alone list moves lastRunAt, not when anything was restored.
  return { count, lastRestoredAt: ledger.lastRestoredAt ?? ledger.lastRunAt };
}

function countIdsStaleUnreviewed(
  client: RbookDatabaseClient,
  table: 'strategic_decisions' | 'learnings',
  ids: readonly number[]
): number {
  if (ids.length === 0) return 0;
  const unreviewed = getTableColumns(client, table).has('last_reviewed_at')
    ? ' AND last_reviewed_at IS NULL'
    : '';
  const result = client.getOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE status = 'stale'${unreviewed} AND id IN (${ids.map(() => '?').join(', ')})`,
    [...ids]
  );
  return result.success ? (result.data?.n ?? 0) : 0;
}

// ─── The current sprint, for display ───────────────────────────────────────────────────────────

/**
 * The sprint the review stands in, for display only (s97-m13): the open sprint with the highest
 * number, else the sprint that closed last by close time. Ages never read it: they count closes
 * ({@link STALENESS_COUNTING_RULE}). A Planned sprint never counts; ids that are not `sprint-N` are
 * skipped.
 */
export function getCurrentSprintNumber(client: RbookDatabaseClient): number | null {
  const open = client.getMany<{ id: string }>(
    `SELECT id FROM sprints WHERE ${statusInSql('status', SPRINT_OPEN_STATUSES)}
     ORDER BY ${sprintIdOrderSql('id', 'DESC')}`,
    []
  );
  const closed = getTableColumns(client, 'sprints').has('end_date')
    ? client.getMany<{ id: string }>(
        `SELECT id FROM sprints s WHERE ${closedSql('s')} ORDER BY julianday(s.end_date) DESC, s.rowid DESC`,
        []
      )
    : null;
  for (const result of [open, closed]) {
    if (!result) continue;
    if (!result.success || !result.data) continue;
    for (const row of result.data) {
      const num = extractSprintNumber(row.id);
      if (num !== null) return num;
    }
  }
  return null;
}

/** The highest canonical sprint number of any status: the bound older flaggers worked under. */
function getHighestSprintNumberAnyStatus(client: RbookDatabaseClient): number | null {
  const result = client.getMany<{ id: string }>(
    `SELECT id FROM sprints ORDER BY ${sprintIdOrderSql('id', 'DESC')}`,
    []
  );
  if (!result.success || !result.data) return null;
  for (const row of result.data) {
    const num = extractSprintNumber(row.id);
    if (num !== null) return num;
  }
  return null;
}

/**
 * Extract the numeric suffix from a sprint ID like "sprint-26" → 26.
 */
function extractSprintNumber(sprintId: string): number | null {
  const match = sprintId.match(/^sprint-(\d+)$/);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) ? num : null;
}

// ─── Helpers ───────────────────────────────────────────────────────────────────────────────────

function countByStatus(client: RbookDatabaseClient, tableName: string, status: string): number {
  const result = client.getOne<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${tableName} WHERE status = ?`,
    [status]
  );
  return result.success ? (result.data?.count ?? 0) : 0;
}

function countRows(
  client: RbookDatabaseClient,
  tableName: string,
  where: string,
  warnings: string[],
  params: unknown[] = []
): number {
  const columns = getTableColumns(client, tableName);
  if (!columns.has('status')) return 0;
  const result = client.getOne<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${tableName} WHERE ${where}`,
    params
  );
  if (!result.success) {
    warnings.push(
      `Staleness count on ${tableName} failed: ${result.error?.message ?? 'unknown'}; the count shown is not complete.`
    );
    return 0;
  }
  return result.data?.count ?? 0;
}

export function resolveThreshold(explicit?: number, env = process.env): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }

  const envValue = getSetting(STALENESS_THRESHOLD_ENV, env);
  if (envValue) {
    const parsed = Number.parseInt(envValue, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return DEFAULT_STALENESS_THRESHOLD;
}

/** A row reviewed at or after this instant is still inside the fixed review window. */
function reviewCutoffJulianDay(nowMs: number): number {
  return julianDay(nowMs - STALENESS_REVIEW_WINDOW_DAYS * 86_400_000);
}

/** Convert by the same millisecond epoch and divisor as SQLite, even for distant read instants. */
function julianDay(ms: number): number {
  return (ms + 210_866_760_000_000) / 86_400_000;
}

function getTableColumns(client: DueReader, tableName: string, warnings?: string[]): Set<string> {
  const result = client.getMany<{ name: string }>(`PRAGMA table_info('${tableName}')`, []);
  if (!result.success || !result.data) {
    warnings?.push(
      `Staleness columns on ${tableName} failed: ${result.error?.message ?? 'unknown'}.`
    );
    return new Set();
  }
  return new Set(result.data.map((row) => row.name));
}
