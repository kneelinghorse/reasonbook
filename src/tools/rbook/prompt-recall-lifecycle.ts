// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reads due marks for selected prompt decisions without spending their delivery deadline.
// ABOUTME: Keeps the selected IDs and their order if the optional review lookup fails.

import type Database from 'better-sqlite3';
import type { QueryParams } from './client';
import type { RecallItem, RecallResult } from './first-prompt-recall';
import { readDueForReview, RECALL_DUE_CHECKPOINT } from './staleness-detection';

// Leave time for rendering, writing the hook output, and its delivery check.
const DELIVERY_RESERVE_MS = 15;
export const RECALL_DUE_DEADLINE = 'recall_due_deadline';
export const RECALL_DUE_UNAVAILABLE = 'recall_due_unavailable';
export type PromptReviewThreshold =
  | number
  | typeof RECALL_DUE_DEADLINE
  | typeof RECALL_DUE_UNAVAILABLE;

export interface RecallDueOptions {
  readonly deadlineAtMs?: number;
  readonly nowMs?: number;
  readonly reviewThreshold?: PromptReviewThreshold;
}

export function markDueRecall(
  db: Database.Database,
  items: readonly RecallItem[],
  options: RecallDueOptions
): Pick<RecallResult, 'items' | 'warnings'> {
  const decisionIds = items.filter((item) => item.status === 'active').map((item) => item.id);
  if (!decisionIds.length) return { items, warnings: [] };
  const threshold = options.reviewThreshold;
  if (typeof threshold === 'string') return { items, warnings: [threshold] };
  const dueDeadline = (options.deadlineAtMs ?? Infinity) - DELIVERY_RESERVE_MS;
  const check = (): 1 => {
    if (Date.now() >= dueDeadline) throw new Error(RECALL_DUE_DEADLINE);
    return 1;
  };
  try {
    check();
    // This is the last store read on this connection. A locked lookup must not block delivery.
    db.pragma('busy_timeout = 0');
    db.function(RECALL_DUE_CHECKPOINT, check);
    const due = readDueForReview(
      {
        getMany<T>(sql: string, params?: QueryParams) {
          check();
          const statement = db.prepare(sql);
          const data = (params ? statement.all(params) : statement.all()) as T[];
          check();
          return { success: true, data };
        },
      },
      { decisionIds, checkDeadline: true, nowMs: options.nowMs, threshold }
    );
    check();
    if (due.unavailableReason || due.warnings.length)
      return { items, warnings: [RECALL_DUE_UNAVAILABLE] };
    const dueIds = new Set(due.decisions.map((item) => item.id));
    return {
      items: items.map((item) => (dueIds.has(item.id) ? { ...item, dueForReview: true } : item)),
      warnings: [],
    };
  } catch (error) {
    const warning =
      error instanceof Error && error.message === RECALL_DUE_DEADLINE
        ? RECALL_DUE_DEADLINE
        : RECALL_DUE_UNAVAILABLE;
    return { items, warnings: [warning] };
  }
}
