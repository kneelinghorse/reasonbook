/**
 * rbook_decisions review + batch_update action tests
 *
 * Tests for decision lifecycle review (staleness scoring, suggested actions)
 * and batch update operations.
 *
 * @module tests/tools/rbook/rbook-decisions-review
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { rbookDecisions } from '../../../src/tools/rbook/rbook-decisions';
import { formatDecisionsForLLM } from '../../../src/tools/rbook/rbook-decisions';
import { rbookLearnings } from '../../../src/tools/rbook/rbook-learnings';
import type { RbookDecisionsReviewResult } from '../../../src/tools/rbook/rbook-decisions-review';
import {
  reviewDecisionStaleness,
  DEFAULT_STALENESS_THRESHOLD,
  type StaleDecisionDetail,
} from '../../../src/tools/rbook/staleness-detection';
import { withClient } from '../../../src/tools/rbook/client';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { PREVIEW_MAX_CHARS } from '../../../src/tools/rbook/text-preview';
import { REREAD_AFTER_ACTING } from '../../../src/tools/rbook/answer-page';

describe('rbook_decisions review & batch_update', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-decisions-review-test-'));
    const rbookDbDir = path.join(tempDir, 'rbook', 'db');
    fs.mkdirSync(rbookDbDir, { recursive: true });
    dbPath = path.join(rbookDbDir, 'rbook.sqlite');

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sprints (
        id TEXT PRIMARY KEY,
        title TEXT,
        focus TEXT,
        status TEXT,
        start_date TEXT,
        end_date TEXT,
        total_missions INTEGER,
        completed_missions INTEGER
      );

      CREATE TABLE strategic_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        context_id TEXT NOT NULL DEFAULT 'master_context',
        decision_text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        sprint_id TEXT,
        snapshot_id INTEGER,
        project_domain TEXT,
        session_id TEXT,
        mission_id TEXT,
        source_chunk_ids TEXT,
        category TEXT,
        superseded_by INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        evidence TEXT
      );

      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);

    // Insert sprints: sprint-1 through sprint-36. s97-m13: 1-35 closed in label order, two weeks
    // apart, as review ages count the closes after a decision's sprint closed.
    for (let i = 1; i <= 36; i++) {
      db.prepare('INSERT INTO sprints (id, title, status, end_date) VALUES (?, ?, ?, ?)').run(
        `sprint-${i}`,
        `Sprint ${i}`,
        i <= 35 ? 'Completed' : 'Active',
        i <= 35 ? new Date(Date.now() - ((36 - i) * 14 + 1) * 86400_000).toISOString() : null
      );
    }

    // Insert decisions at various sprint ages
    const insertDecision = db.prepare(
      `INSERT INTO strategic_decisions (decision_text, created_at, sprint_id, status, category, evidence, superseded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );

    // Old decision (sprint-5, 30 closes after it) — due for a review
    insertDecision.run(
      'Use REST API for all endpoints',
      '2025-01-01T00:00:00Z',
      'sprint-5',
      'active',
      'architectural',
      null,
      null
    );

    // Moderately old (sprint-20, age=16) — stale
    insertDecision.run(
      'Prefer SQLite for local storage',
      '2025-06-01T00:00:00Z',
      'sprint-20',
      'stale',
      null,
      null,
      null
    );

    // Approaching staleness (sprint-28, age=8) — "review"
    insertDecision.run(
      'Use Zod for schema validation',
      '2025-09-01T00:00:00Z',
      'sprint-28',
      'active',
      'tooling',
      null,
      null
    );

    // Recent (sprint-35, age=1) — should NOT appear
    insertDecision.run(
      'Sprint 36 theme: Intelligence',
      '2026-03-01T00:00:00Z',
      'sprint-35',
      'active',
      null,
      null,
      null
    );

    // Old with evidence (sprint-10, age=26) — "confirm"
    insertDecision.run(
      'Event sourcing for audit trail',
      '2025-02-01T00:00:00Z',
      'sprint-10',
      'active',
      'architectural',
      '[{"type":"collection","id":"abc123"}]',
      null
    );

    // Already archived — should NOT appear
    insertDecision.run(
      'Deprecated approach',
      '2024-01-01T00:00:00Z',
      'sprint-3',
      'archived',
      null,
      null,
      null
    );

    // Old decision that is supersession target (sprint-8) — "confirm"
    insertDecision.run(
      'Use MCP for all tools',
      '2025-01-15T00:00:00Z',
      'sprint-8',
      'active',
      null,
      null,
      null
    );
    // Another decision superseded by the above
    insertDecision.run(
      'Old tool pattern',
      '2025-01-10T00:00:00Z',
      'sprint-7',
      'superseded',
      null,
      null,
      7
    );

    db.close();

    // Clear detector cache
    RbookDetector.getInstance().clearCache();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    RbookDetector.getInstance().clearCache();
  });

  describe('review action', () => {
    it('counts verified decision evidence as a citation without retargeting foreign or copied ids', async () => {
      const db = new Database(dbPath);
      try {
        const daysAgo = (days: number): string =>
          new Date(Date.now() - days * 86_400_000).toISOString();
        db.exec(`
          ALTER TABLE strategic_decisions ADD COLUMN project_id TEXT;
          INSERT INTO metadata VALUES ('project_id', 'local');
        `);
        db.prepare('UPDATE strategic_decisions SET created_at = ? WHERE id = 1').run(daysAgo(740));
        const add = db.prepare(`
          INSERT INTO strategic_decisions (decision_text, created_at, sprint_id, evidence, project_id)
          VALUES (?, ?, 'sprint-5', ?, ?)
        `);
        const target = Number(
          add.run('Unrelated local decision', daysAgo(730), null, 'local').lastInsertRowid
        );
        const ref = (id: number) => JSON.stringify([{ type: 'decision', id: String(id) }]);
        const local = Number(
          add.run('Local evidence only', daysAgo(700), ref(1), 'local').lastInsertRowid
        );
        const foreign = Number(
          add.run('Foreign evidence', daysAgo(700), ref(target), 'foreign').lastInsertRowid
        );
        db.prepare('UPDATE strategic_decisions SET mission_id = ? WHERE id = ?').run(
          'm-foreign\nForeign mission wording',
          foreign
        );
        const copied = Number(
          add.run('Copied evidence', daysAgo(700), ref(target), 'local').lastInsertRowid
        );
        db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(
          `spin_out_origin:decision:${copied}`,
          JSON.stringify({
            operationId: 'older-copy',
            sourceProjectId: 'foreign',
            sourceRoot: '/source',
            sourceId: 1,
            targetProjectId: 'local',
            targetRoot: tempDir,
            targetId: copied,
          })
        );

        const result = await rbookDecisions({
          action: 'review',
          projectRoot: tempDir,
          pageSize: 20,
        });
        expect(result.success).toBe(true);
        const rendered = formatDecisionsForLLM('review', result);
        expect(rendered).toMatch(
          /⟪untrusted, from proj:foreign⟫[^\n]*m-foreign Foreign mission wording[^\n]*Foreign evidence ⟪\/untrusted⟫/
        );
        expect(rendered).not.toContain('\nForeign mission wording');
        const rows = (result.data as RbookDecisionsReviewResult).decisions;
        expect(rows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: 1, due: true, cited: true }),
            expect.objectContaining({ id: target, due: true, cited: false }),
            expect.objectContaining({ id: local, due: false, hasEvidence: true, cites: true }),
            expect.objectContaining({
              id: foreign,
              projectId: 'foreign',
              due: false,
              hasEvidence: true,
              cites: false,
            }),
            expect.objectContaining({ id: copied, due: false, hasEvidence: true, cites: false }),
          ])
        );
      } finally {
        db.close();
      }
    });

    it('keeps due rows first by their close dates with source mission and citation facts', async () => {
      const db = new Database(dbPath);
      try {
        const daysAgo = (days: number): string =>
          new Date(Date.now() - days * 86_400_000).toISOString();
        db.exec(`
          CREATE TABLE missions (id TEXT PRIMARY KEY, status TEXT);
          INSERT INTO missions VALUES ('m-open', 'In Progress');
          UPDATE strategic_decisions SET mission_id = 'm-open' WHERE id = 1;
          CREATE TABLE learnings (
            id INTEGER PRIMARY KEY, content TEXT, status TEXT, created_at TEXT,
            sprint_id TEXT, mission_id TEXT, last_reviewed_at TEXT, evergreen INTEGER DEFAULT 0
          );
        `);
        const addDecision = db.prepare(`
          INSERT INTO strategic_decisions (decision_text, created_at, sprint_id)
          VALUES (?, ?, ?)
        `);
        addDecision.run('Same oldest anchor, newer ID', daysAgo(600), 'sprint-5');
        addDecision.run('Created before the first close, cites d:1', daysAgo(720), null);
        db.prepare('UPDATE strategic_decisions SET created_at = ? WHERE id = 1').run(daysAgo(750));
        db.prepare('INSERT INTO learnings VALUES (1, ?, ?, ?, ?, ?, NULL, 0)').run(
          'Use d:1 before changing the API',
          'active',
          daysAgo(600),
          'sprint-4',
          'm-open'
        );

        const result = await rbookDecisions({ action: 'review', projectRoot: tempDir });
        expect(result.success).toBe(true);
        const data = result.data as RbookDecisionsReviewResult;
        expect(data).toMatchObject({ dueDecisionCount: 3, dueLearningCount: 1 });
        expect(data.decisions.slice(0, 3)).toMatchObject([
          { id: 10, due: true, cites: true },
          { id: 1, due: true, cited: true, missionId: 'm-open', missionStatus: 'In Progress' },
          { id: 9, due: true },
        ]);
        expect(data.learnings).toMatchObject([
          { id: 1, due: true, cites: true, missionId: 'm-open', missionStatus: 'In Progress' },
        ]);
        expect(result.warnings).toContainEqual(
          expect.stringContaining('sprints that closed after')
        );
      } finally {
        db.close();
      }
    });

    it('prints reaffirm calls that stamp both rows, removing them from the due list', async () => {
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE learnings (
          id INTEGER PRIMARY KEY, content TEXT, status TEXT, created_at TEXT, sprint_id TEXT,
          last_reviewed_at TEXT, evergreen INTEGER DEFAULT 0
        );
      `);
      db.prepare('INSERT INTO learnings VALUES (1, ?, ?, ?, ?, NULL, 0)').run(
        'Stand by this working rule',
        'active',
        new Date(Date.now() - 600 * 86_400_000).toISOString(),
        'sprint-4'
      );
      db.close();

      const projectRoot = tempDir;
      const review = () => rbookDecisions({ action: 'review', projectRoot });
      const result = await review();
      const text = formatDecisionsForLLM('review', result);
      expect(text).toContain(
        `rbook_decisions(action="reaffirm", decisionId=1, projectRoot=${JSON.stringify(projectRoot)})`
      );
      expect(text).toContain(
        `rbook_learnings(action="reaffirm", learningId=1, projectRoot=${JSON.stringify(projectRoot)})`
      );
      expect(
        await rbookDecisions({ action: 'reaffirm', decisionId: 1, projectRoot })
      ).toMatchObject({ success: true, data: { newStatus: 'active' } });
      expect(
        await rbookLearnings({ action: 'reaffirm', learningId: 1, projectRoot })
      ).toMatchObject({
        success: true,
        data: { status: 'active' },
      });
      const after = await review();
      expect(after.data).toMatchObject({ dueDecisionCount: 0, dueLearningCount: 0, learnings: [] });
      const afterData = after.data as RbookDecisionsReviewResult;
      expect(afterData.decisions).not.toContainEqual(expect.objectContaining({ id: 1 }));
    });

    it('does not reactivate or remove the successor of a decision changed since a due review', async () => {
      const projectRoot = tempDir;
      const before = await rbookDecisions({
        action: 'review',
        includeApproaching: false,
        projectRoot,
      });
      expect(formatDecisionsForLLM('review', before)).toContain('reaffirm');
      expect(
        await rbookDecisions({ action: 'update', decisionId: 1, supersededBy: 7, projectRoot })
      ).toMatchObject({ success: true });
      expect(
        await rbookDecisions({ action: 'reaffirm', decisionId: 1, projectRoot })
      ).toMatchObject({ success: true, data: { newStatus: 'superseded', supersededBy: 7 } });
    });

    it('returns decisions with staleness scores and suggested actions', async () => {
      const result = await rbookDecisions({
        action: 'review',
        projectRoot: tempDir,
      });

      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.currentSprintNumber).toBe(36);
      expect(data.threshold).toBe(DEFAULT_STALENESS_THRESHOLD);
      expect(data.decisions.length).toBeGreaterThan(0);

      // Verify scoring
      for (const d of data.decisions) {
        expect(d.stalenessScore).toBeGreaterThanOrEqual(0);
        expect(d.stalenessScore).toBeLessThanOrEqual(1);
        expect(d.sprintAge).toBeGreaterThan(0);
        expect(['reaffirm', 'review', 'confirm']).toContain(d.suggestedAction);
        expect(d.suggestedReason).toBeTruthy();
      }
    });

    it('asks for a review of very old decisions and leaves the lifecycle choice explicit', async () => {
      const result = await rbookDecisions({
        action: 'review',
        projectRoot: tempDir,
      });

      const data = result.data as any;
      const oldDecision = data.decisions.find((d: StaleDecisionDetail) =>
        d.text.includes('REST API')
      );
      expect(oldDecision).toBeDefined();
      expect(oldDecision.suggestedAction).toBe('reaffirm');
      expect(oldDecision.stalenessScore).toBe(1); // Capped at 1.0
      expect(oldDecision.sprintAge).toBe(30);
    });

    it('suggests confirm for decisions with evidence', async () => {
      const result = await rbookDecisions({
        action: 'review',
        projectRoot: tempDir,
      });

      const data = result.data as any;
      const evidenced = data.decisions.find((d: StaleDecisionDetail) =>
        d.text.includes('Event sourcing')
      );
      expect(evidenced).toBeDefined();
      expect(evidenced.suggestedAction).toBe('confirm');
      expect(evidenced.hasEvidence).toBe(true);
    });

    it('suggests confirm for supersession targets', async () => {
      const result = await rbookDecisions({
        action: 'review',
        projectRoot: tempDir,
      });

      const data = result.data as any;
      const referenced = data.decisions.find((d: StaleDecisionDetail) =>
        d.text.includes('Use MCP')
      );
      expect(referenced).toBeDefined();
      expect(referenced.suggestedAction).toBe('confirm');
      expect(referenced.isReferenced).toBe(true);
    });

    it('excludes recent decisions (current sprint)', async () => {
      const result = await rbookDecisions({
        action: 'review',
        projectRoot: tempDir,
      });

      const data = result.data as any;
      const recent = data.decisions.find((d: StaleDecisionDetail) =>
        d.text.includes('Sprint 36 theme')
      );
      expect(recent).toBeUndefined();
    });

    it('excludes already archived decisions', async () => {
      const result = await rbookDecisions({
        action: 'review',
        projectRoot: tempDir,
      });

      const data = result.data as any;
      const archived = data.decisions.find((d: StaleDecisionDetail) =>
        d.text.includes('Deprecated approach')
      );
      expect(archived).toBeUndefined();
    });

    it('places the due set before optional rows', async () => {
      const result = await rbookDecisions({
        action: 'review',
        projectRoot: tempDir,
      });

      const data = result.data as any;
      expect(data.decisions.map((d: StaleDecisionDetail) => d.due)).toEqual([
        true,
        false,
        false,
        false,
      ]);
    });

    it('formats review output for LLM', async () => {
      const result = await rbookDecisions({
        action: 'review',
        projectRoot: tempDir,
      });

      const formatted = formatDecisionsForLLM('review', result);
      expect(formatted).toContain('Decision Lifecycle Review');
      expect(formatted).toContain('Due for review: 1 decision(s), 0 learning(s).');
      expect(formatted).toContain('If it still holds: rbook_decisions(action="reaffirm"');
      expect(formatted).not.toMatch(/suggested: archive|batch_update/i);
    });
  });

  describe('review pages (s106-m03)', () => {
    const long = 'Old due decision '.repeat(30).trim();

    beforeEach(() => {
      const db = new Database(dbPath);
      const insert = db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, sprint_id, status)
         VALUES (?, '2025-01-02T00:00:00Z', 'sprint-5', 'active')`
      );
      for (let i = 0; i < 25; i++) insert.run(i === 0 ? long : `Old decision ${i + 1}`);
      db.close();
    });

    async function review(params: Record<string, unknown> = {}) {
      return rbookDecisions({ action: 'review', projectRoot: tempDir, ...params } as never);
    }

    it('returns 8 decisions a page, with every count over all of them, and pages to the last', async () => {
      // OODS-Forge's review was 258,332 characters: every candidate, in full, on one answer; 10 a
      // page still reached 20,128.
      const whole = await withClient(
        (client) => ({ success: true as const, data: reviewDecisionStaleness(client) }),
        { projectRoot: tempDir }
      );
      const all = whole.data!.decisions;
      const count = (action: string) => all.filter((d) => d.suggestedAction === action).length;
      const first = await review();
      const data = first.data as any;
      expect(all.length).toBeGreaterThan(20);
      expect(data.decisions).toHaveLength(8);
      expect(data.decisionCount).toBe(all.length);
      expect(data.countsByAction).toEqual({
        archive: 0,
        reaffirm: count('reaffirm'),
        review: count('review'),
        confirm: count('confirm'),
      });
      expect(data).toMatchObject({ page: 1, pageSize: 8, hasMore: true, nextPage: 2 });
      const text = formatDecisionsForLLM('review', first);
      expect(text).toContain(`Showing 1–8 of ${all.length} decisions`);
      expect(text).toContain(
        `Next page: rbook_decisions(action="review", projectRoot=${JSON.stringify(tempDir)}, page=2).`
      );
      expect(data.dueDecisionCount).toBe(all.filter((d) => d.due).length);
      expect(text).toContain(`action="reaffirm", decisionId=${all[7].id},`);
      expect(text).not.toContain(`action="reaffirm", decisionId=${all[8].id},`);

      const seen: number[] = data.decisions.map((d: StaleDecisionDetail) => d.id);
      let page: number | null = data.nextPage;
      while (page !== null) {
        const next = (await review({ page })).data as any;
        expect(next.countsByAction).toEqual(data.countsByAction);
        seen.push(...next.decisions.map((d: StaleDecisionDetail) => d.id));
        page = next.nextPage;
      }
      expect(seen).toEqual(all.map((d) => d.id));
    });

    it('skips candidates when a page is acted on and the Next page call follows (critic B2)', async () => {
      // Why the note exists: archiving page 1 moves the later candidates up, so page 2 starts past
      // rows no page showed. If paging ever stops shifting rows, this fails and the note can go.
      const first = (await review()).data as any;
      const archive = first.decisions
        .filter((d: StaleDecisionDetail) => d.due)
        .map((d: StaleDecisionDetail) => d.id);
      expect(archive.length).toBeGreaterThan(0);
      const before = await withClient(
        (client) => ({ success: true as const, data: reviewDecisionStaleness(client) }),
        { projectRoot: tempDir }
      );
      await rbookDecisions({
        action: 'batch_update',
        decisionIds: archive,
        status: 'archived',
        projectRoot: tempDir,
      });
      const seen = new Set<number>(first.decisions.map((d: StaleDecisionDetail) => d.id));
      let page: number | null = first.nextPage;
      while (page !== null) {
        const next = (await review({ page })).data as any;
        next.decisions.forEach((d: StaleDecisionDetail) => seen.add(d.id));
        page = next.nextPage;
      }
      expect(before.data!.decisions.some((d) => !seen.has(d.id))).toBe(true);
    });

    it('reaches every candidate when each acted-on page is read again, as its note says', async () => {
      const first = (await review()).data as any;
      expect(first.pageNote).toBe(REREAD_AFTER_ACTING);
      expect(formatDecisionsForLLM('review', { success: true, data: first } as never)).toContain(
        REREAD_AFTER_ACTING
      );
      const all = await withClient(
        (client) => ({ success: true as const, data: reviewDecisionStaleness(client) }),
        { projectRoot: tempDir }
      );
      // Archive the even-numbered due candidates and leave the rest: acting on a property of
      // the row, not its place, leaves page 1 full of rows left alone, so Next page must be used.
      const seen = new Set<number>();
      const handled = new Set<number>();
      let page = 1;
      for (let calls = 0; calls < 60; calls++) {
        const data = (await review({ page })).data as any;
        data.decisions.forEach((d: StaleDecisionDetail) => seen.add(d.id));
        const fresh = data.decisions.filter((d: StaleDecisionDetail) => !handled.has(d.id));
        fresh.forEach((d: StaleDecisionDetail) => handled.add(d.id));
        const archive = fresh
          .filter((d: StaleDecisionDetail) => d.due && d.id % 2 === 0)
          .map((d: StaleDecisionDetail) => d.id);
        if (archive.length > 0) {
          await rbookDecisions({
            action: 'batch_update',
            decisionIds: archive,
            status: 'archived',
            projectRoot: tempDir,
          });
          continue; // read the same page again
        }
        if (data.nextPage === null) break;
        page = data.nextPage;
      }
      expect(all.data!.decisions.filter((d) => !seen.has(d.id))).toEqual([]);
      expect(page).toBeGreaterThanOrEqual(2);
    });

    it('previews a long decision with its full length, and pageSize sets the page', async () => {
      const data = (await review({ pageSize: 50 })).data as any;
      expect(data.decisions).toHaveLength(data.decisionCount);
      expect(data.hasMore).toBe(false);
      const cut = data.decisions.find((d: { truncated: boolean }) => d.truncated);
      expect(cut).toMatchObject({ fullLength: long.length });
      expect(cut.text.length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS);
      expect(formatDecisionsForLLM('review', { success: true, data } as never)).toContain(
        `rbook_decisions(action="show", decisionId=${cut.id}, projectRoot=${JSON.stringify(tempDir)})`
      );
    });
  });

  describe('batch_update action', () => {
    it('archives multiple decisions at once', async () => {
      const result = await rbookDecisions({
        action: 'batch_update',
        decisionIds: [1, 2],
        status: 'archived',
        projectRoot: tempDir,
      });

      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.updated).toBe(2);
      expect(data.requested).toBe(2);
      expect(data.notFound).toEqual([]);
      expect(data.status).toBe('archived');

      // Verify in database
      const db = new Database(dbPath);
      const d1 = db.prepare('SELECT status FROM strategic_decisions WHERE id = 1').get() as any;
      const d2 = db.prepare('SELECT status FROM strategic_decisions WHERE id = 2').get() as any;
      expect(d1.status).toBe('archived');
      expect(d2.status).toBe('archived');
      db.close();
    });

    it('reports not found IDs', async () => {
      const result = await rbookDecisions({
        action: 'batch_update',
        decisionIds: [1, 999],
        status: 'archived',
        projectRoot: tempDir,
      });

      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.updated).toBe(1);
      expect(data.notFound).toEqual([999]);
    });

    it('reports already-in-status IDs', async () => {
      const result = await rbookDecisions({
        action: 'batch_update',
        decisionIds: [6], // Already archived
        status: 'archived',
        projectRoot: tempDir,
      });

      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.updated).toBe(0);
      expect(data.alreadyInStatus).toEqual([6]);
    });

    it('rejects empty decisionIds', async () => {
      const result = await rbookDecisions({
        action: 'batch_update',
        decisionIds: [],
        status: 'archived',
        projectRoot: tempDir,
      });

      expect(result.success).toBe(false);
    });

    it('rejects invalid status AT RUNTIME, independently of the schema', async () => {
      // s86-m04 tightened `status` to a 4-member z.enum, so the cast is now needed to express a
      // value the TYPE forbids. Keeping this test is the point: the consolidated zod schemas are
      // never parsed at runtime (src/index.ts casts every case), so the zod enum rejects NOTHING
      // an agent can send. What actually rejects this is the handler's own guard — and this
      // assertion is the only thing that proves that guard exists rather than being assumed from
      // the presence of a schema.
      const result = await rbookDecisions({
        action: 'batch_update',
        decisionIds: [1],
        status: 'invalid_status' as unknown as 'archived',
        projectRoot: tempDir,
      });

      expect(result.success).toBe(false);
    });

    it('formats batch_update output for LLM', async () => {
      const result = await rbookDecisions({
        action: 'batch_update',
        decisionIds: [1, 2, 3],
        status: 'archived',
        projectRoot: tempDir,
      });

      const formatted = formatDecisionsForLLM('batch_update', result);
      expect(formatted).toContain('Batch Decision Update');
      expect(formatted).toContain('archived');
    });
  });

  describe('reviewDecisionStaleness (direct)', () => {
    it('returns empty when no sprints exist', async () => {
      // Create a DB with no sprints
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-review-'));
      const emptyDbDir = path.join(emptyDir, 'rbook', 'db');
      fs.mkdirSync(emptyDbDir, { recursive: true });
      const emptyDbPath = path.join(emptyDbDir, 'rbook.sqlite');

      const db = new Database(emptyDbPath);
      db.exec(`
        CREATE TABLE sprints (id TEXT PRIMARY KEY, title TEXT, status TEXT, start_date TEXT, end_date TEXT, total_missions INTEGER, completed_missions INTEGER, focus TEXT);
        CREATE TABLE strategic_decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, context_id TEXT DEFAULT 'master_context', decision_text TEXT NOT NULL, created_at TEXT NOT NULL, sprint_id TEXT, status TEXT DEFAULT 'active', category TEXT, evidence TEXT, superseded_by INTEGER, snapshot_id INTEGER, project_domain TEXT, session_id TEXT, mission_id TEXT, source_chunk_ids TEXT);
        CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
      `);
      db.close();

      RbookDetector.getInstance().clearCache();

      const result = await rbookDecisions({
        action: 'review',
        projectRoot: emptyDir,
      });

      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.decisions).toEqual([]);
      expect(data.currentSprintNumber).toBeNull();

      fs.rmSync(emptyDir, { recursive: true, force: true });
    });

    it('includeApproaching=false lists exactly the due decisions', async () => {
      const result = await rbookDecisions({
        action: 'review',
        includeApproaching: false,
        projectRoot: tempDir,
      });

      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.decisions).toMatchObject([{ id: 1, status: 'active', due: true }]);
    });
  });
});
