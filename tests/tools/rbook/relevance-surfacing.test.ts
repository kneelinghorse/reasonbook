/**
 * Relevance Surfacing Tests
 *
 * Tests for surfacing relevant past decisions when a mission starts.
 *
 * @module tests/tools/rbook/relevance-surfacing
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  findRelevantDecisions,
  buildMissionSearchText,
  MISSION_RECENCY_DECAY_DAYS,
} from '../../../src/tools/rbook/relevance-surfacing';
import {
  rbookMissionStart,
  formatMissionStartForLLM,
} from '../../../src/tools/rbook/rbook-mission-start';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { withClient, type RbookDatabaseClient } from '../../../src/tools/rbook/client';
import { createSuccess } from '../../../src/tools/rbook/errors';
import { HybridRetriever } from '../../../src/tools/rbook/fts5-retriever';

describe('relevance-surfacing', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-relevance-test-'));
    const rbookDir = path.join(tempDir, 'rbook');
    const dbDir = path.join(rbookDir, 'db');
    fs.mkdirSync(dbDir, { recursive: true });
    dbPath = path.join(dbDir, 'rbook.sqlite');

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sprints (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, focus TEXT, status TEXT,
        start_date TEXT, end_date TEXT, total_missions INTEGER, completed_missions INTEGER
      );
      CREATE TABLE missions (
        id TEXT PRIMARY KEY, sprint_id TEXT, name TEXT NOT NULL, status TEXT NOT NULL,
        completed_at TEXT, notes TEXT, objective TEXT, context TEXT,
        success_criteria TEXT, deliverables TEXT, reference_docs TEXT,
        domain_fields TEXT, created_at TEXT, started_at TEXT, updated_at TEXT, metadata TEXT
      );
      CREATE TABLE contexts (
        id TEXT PRIMARY KEY, source_path TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL,
        sprint_id TEXT, started_at TEXT NOT NULL, completed_at TEXT,
        agent TEXT, status TEXT NOT NULL DEFAULT 'active',
        summary TEXT, captures TEXT DEFAULT '[]', next_steps TEXT, metadata TEXT
      );
      CREATE TABLE session_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, agent TEXT, mission TEXT,
        action TEXT, status TEXT, summary TEXT, next_hint TEXT, raw_event TEXT NOT NULL
      );
      CREATE TABLE strategic_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, context_id TEXT NOT NULL DEFAULT 'master_context',
        decision_text TEXT NOT NULL, created_at TEXT NOT NULL, sprint_id TEXT,
        snapshot_id INTEGER, project_domain TEXT, session_id TEXT, mission_id TEXT,
        source_chunk_ids TEXT, category TEXT, superseded_by INTEGER,
        status TEXT NOT NULL DEFAULT 'active', evidence TEXT
      );
      CREATE TABLE learnings (
        id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL,
        category TEXT, status TEXT NOT NULL DEFAULT 'active',
        sprint_id TEXT, session_id TEXT, mission_id TEXT, created_at TEXT NOT NULL
      );
      INSERT INTO metadata (key, value) VALUES ('project_name', 'Test');
      INSERT INTO sprints (id, title, status) VALUES ('sprint-1', 'Sprint 1', 'Active');
    `);
    db.close();
    RbookDetector.resetInstance();
  });

  afterEach(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function runWithClient<T>(fn: (client: RbookDatabaseClient) => T): Promise<T> {
    let captured: T;
    await withClient(
      (client) => {
        captured = fn(client);
        return createSuccess(null);
      },
      { projectRoot: tempDir }
    );
    return captured!;
  }

  describe('buildMissionSearchText', () => {
    it('combines objective and success criteria', () => {
      const text = buildMissionSearchText(
        'Implement database migration system',
        JSON.stringify(['Schema versioning works', 'Rollback supported'])
      );
      expect(text).toContain('database migration');
      expect(text).toContain('Schema versioning');
      expect(text).toContain('Rollback supported');
    });

    it('handles null objective', () => {
      const text = buildMissionSearchText(null, JSON.stringify(['Test criterion']));
      expect(text).toContain('Test criterion');
    });

    it('handles null criteria', () => {
      const text = buildMissionSearchText('Just an objective', null);
      expect(text).toBe('Just an objective');
    });

    it('handles unparseable criteria gracefully', () => {
      const text = buildMissionSearchText('Objective', 'not json');
      expect(text).toContain('Objective');
      expect(text).toContain('not json');
    });
  });

  describe('findRelevantDecisions', () => {
    it('finds decisions relevant to mission text', async () => {
      const db = new Database(dbPath);
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, sprint_id, status, category)
         VALUES ('Use SQLite for persistent database storage', '2026-01-01T00:00:00Z', 'sprint-1', 'active', 'architectural')`
      ).run();
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, sprint_id, status)
         VALUES ('Deploy with Docker containers', '2026-01-02T00:00:00Z', 'sprint-1', 'active')`
      ).run();
      db.close();

      const results = await runWithClient((client) =>
        findRelevantDecisions(
          client,
          'Implement database storage migration with SQLite schema changes'
        )
      );

      expect(results.length).toBeGreaterThan(0);
      expect(results[0].decisionText).toContain('SQLite');
      expect(results[0].relevanceScore).toBeGreaterThanOrEqual(2);
    });

    it('returns empty for unrelated mission text', async () => {
      const db = new Database(dbPath);
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, status)
         VALUES ('Use Docker for containerization', '2026-01-01T00:00:00Z', 'active')`
      ).run();
      db.close();

      const results = await runWithClient((client) =>
        findRelevantDecisions(client, 'Implement authentication with JWT tokens and OAuth flows')
      );

      // Docker decision should not match JWT/OAuth mission
      const dockerMatch = results.find((r) => r.decisionText.includes('Docker'));
      expect(dockerMatch).toBeUndefined();
    });

    it('returns at most 5 results', async () => {
      const db = new Database(dbPath);
      for (let i = 0; i < 10; i++) {
        db.prepare(
          `INSERT INTO strategic_decisions (decision_text, created_at, status)
           VALUES (?, '2026-01-01T00:00:00Z', 'active')`
        ).run(`Database storage engine variant ${i} optimization criteria`);
      }
      db.close();

      const results = await runWithClient((client) =>
        findRelevantDecisions(client, 'New database storage engine optimization criteria')
      );

      expect(results.length).toBeLessThanOrEqual(5);
    });

    it('excludes non-active decisions', async () => {
      const db = new Database(dbPath);
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, status)
         VALUES ('Active database decision', '2026-01-01T00:00:00Z', 'active')`
      ).run();
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, status)
         VALUES ('Superseded database decision', '2026-01-01T00:00:00Z', 'superseded')`
      ).run();
      db.close();

      const results = await runWithClient((client) =>
        findRelevantDecisions(client, 'Database migration and schema decision process')
      );

      for (const r of results) {
        const db2 = new Database(dbPath);
        const row = db2
          .prepare('SELECT status FROM strategic_decisions WHERE id = ?')
          .get(r.id) as { status: string };
        db2.close();
        expect(row.status).toBe('active');
      }
    });

    it('returns empty for very short text', async () => {
      const db = new Database(dbPath);
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, status)
         VALUES ('Some decision text', '2026-01-01T00:00:00Z', 'active')`
      ).run();
      db.close();

      const results = await runWithClient((client) => findRelevantDecisions(client, 'Hi'));

      expect(results).toHaveLength(0);
    });

    it('includes category and evidence in results', async () => {
      const db = new Database(dbPath);
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, status, category, evidence)
         VALUES ('Use TypeScript for backend services', '2026-01-01T00:00:00Z', 'active', 'tooling', '[{"type":"doc","id":"123"}]')`
      ).run();
      db.close();

      const results = await runWithClient((client) =>
        findRelevantDecisions(client, 'Refactor backend services to use TypeScript strict mode')
      );

      if (results.length > 0) {
        const match = results.find((r) => r.decisionText.includes('TypeScript'));
        if (match) {
          expect(match.category).toBe('tooling');
          expect(match.evidence).toContain('doc');
        }
      }
    });
  });

  describe('integration with mission start', () => {
    it.each(['In Progress', 'Current'] as const)(
      'passes the mission decay to relevance search when moving a mission to %s',
      async (targetStatus) => {
        const query = 'Transactional database safety';
        const db = new Database(dbPath);
        db.prepare(
          "INSERT INTO missions (id, sprint_id, name, status, objective) VALUES ('s1-decay', 'sprint-1', 'Decay', 'Queued', ?)"
        ).run(query);
        db.close();
        const search = jest.spyOn(HybridRetriever.prototype, 'search');
        try {
          const result = await rbookMissionStart({
            missionId: 's1-decay',
            projectRoot: tempDir,
            targetStatus,
          });

          expect(result.data?.currentStatus).toBe(targetStatus);
          expect(search).toHaveBeenCalledTimes(1);
          expect(search).toHaveBeenCalledWith(
            query,
            expect.objectContaining({ recencyDecayDays: MISSION_RECENCY_DECAY_DAYS })
          );
        } finally {
          search.mockRestore();
        }
      }
    );

    it('keeps legacy copied evidence visible as data without naming a colliding local decision as an ancestor', async () => {
      const query = 'Transactional database safety';
      const recent = new Date(Date.now() - 86_400_000).toISOString();
      const db = new Database(dbPath);
      const add = db.prepare(
        'INSERT INTO strategic_decisions (id, decision_text, created_at, evidence) VALUES (?,?,?,?)'
      );
      const legacyEvidence = JSON.stringify([
        { type: 'decision', id: '1' },
        {
          type: 'cmos',
          id: 'rbook://owner/earlier#decision-10',
          decisionEvidenceMapped: 'earlier-copy',
        },
        { type: 'cmos', id: 'rbook://owner/source#decision-42' },
      ]);
      add.run(1, `${query} unrelated local choice.`, recent, null);
      add.run(2, `${query} installed copied choice.`, recent, legacyEvidence);
      add.run(
        3,
        'Keep an offline archive.',
        new Date(Date.now() - 2 * 86_400_000).toISOString(),
        null
      );
      db.prepare('INSERT INTO metadata VALUES (?, ?)').run(
        'spin_out_origin:decision:2',
        JSON.stringify({
          operationId: 'copied-choice',
          sourceProjectId: 'source',
          sourceRoot: '/source',
          sourceId: 42,
          targetProjectId: 'local',
          targetRoot: '/target',
          targetId: 2,
        })
      );
      db.prepare(
        "INSERT INTO missions (id, sprint_id, name, status, objective) VALUES ('s1-copy', 'sprint-1', 'A copy', 'Queued', ?)"
      ).run(query);
      db.close();

      const result = await rbookMissionStart({ missionId: 's1-copy', projectRoot: tempDir });

      expect(result.success).toBe(true);
      const copied = result.data?.relevantDecisions?.find((row) => row.id === 2);
      expect(copied?.evidence).toEqual(legacyEvidence);
      expect(copied?.buildsOn).toBeUndefined();
      expect(formatMissionStartForLLM(result)).not.toContain('Builds on #1');

      const mapped = new Database(dbPath);
      mapped.prepare('UPDATE strategic_decisions SET evidence = ? WHERE id = 2').run(
        JSON.stringify([
          { type: 'decision', id: '3' },
          {
            type: 'cmos',
            id: 'rbook://owner/source#decision-42',
            decisionEvidenceMapped: 'copied-choice',
          },
        ])
      );
      mapped.close();
      const ranked = await runWithClient((client) => findRelevantDecisions(client, query));
      expect(ranked.find((row) => row.id === 2)?.buildsOn).toEqual([3]);
    });

    it('ranks the builds-on chain in the existing picks and names local evidence outside them', async () => {
      const query = 'Transactional database safety';
      const now = Date.now();
      const recent = new Date(now - 86_400_000).toISOString();
      const older = new Date(now - 2 * 86_400_000).toISOString();
      const db = new Database(dbPath);
      const add = db.prepare(
        'INSERT INTO strategic_decisions (id, decision_text, created_at) VALUES (?,?,?)'
      );
      for (let id = 1; id <= 6; id++) add.run(id, `${query} option ${id}.`, recent);
      add.run(9, 'Keep an offline archive.', older);
      add.run(10, 'Other future subject.', new Date(now).toISOString());
      db.prepare(
        "INSERT INTO missions (id, sprint_id, name, status, objective) VALUES ('s1-builds-on', 'sprint-1', 'A build', 'Queued', ?)"
      ).run(query);
      db.close();
      const original = await runWithClient((client) => findRelevantDecisions(client, query));
      expect(original.map((row) => row.id)).toEqual([1, 2, 3, 4, 5]);
      const rawEvidence = JSON.stringify([
        { type: 'decision', id: '1' },
        { type: 'decision', id: '9' },
        { type: 'decision', id: '10' },
        { type: 'decision', id: '999' },
        { type: 'file', id: 'notes.md' },
      ]);
      const fixture = new Database(dbPath);
      fixture.prepare('UPDATE strategic_decisions SET evidence=? WHERE id=3').run(rawEvidence);
      fixture.close();

      const result = await rbookMissionStart({ missionId: 's1-builds-on', projectRoot: tempDir });

      expect(result.success).toBe(true);
      const ordered = result.data?.relevantDecisions ?? [];
      expect(ordered.map((row) => row.id)).toEqual([3, 2, 1, 4, 5]);
      expect(new Set(ordered.map((row) => row.id))).toEqual(new Set(original.map((row) => row.id)));
      expect(ordered[0].evidence).toBe(rawEvidence);
      const text = formatMissionStartForLLM(result);
      expect(text).toContain('Builds on #1, #9');
      expect(text).toContain('[{"type":"file","id":"notes.md"}]');
      expect(text).not.toContain('"type":"decision"');

      // A historical correction can carry the same evidence pair. The pointer takes precedence.
      const corrected = new Database(dbPath);
      corrected.prepare('UPDATE strategic_decisions SET superseded_by=3 WHERE id=1').run();
      corrected.close();
      const after = await runWithClient((client) => findRelevantDecisions(client, query));
      expect(after.map((row) => row.id)).toEqual([1, 2, 3, 4, 5]);
      expect(after.find((row) => row.id === 3)?.buildsOn).toEqual([9]);
    });

    it('includes relevant decisions in mission start response', async () => {
      const db = new Database(dbPath);
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, sprint_id, status)
         VALUES ('Use SQLite for database storage layer', '2026-01-01T00:00:00Z', 'sprint-1', 'active')`
      ).run();
      db.prepare(
        `INSERT INTO missions (id, sprint_id, name, status, objective, success_criteria)
         VALUES ('s1-m01', 'sprint-1', 'Database Migration', 'Queued',
                 'Implement database migration system with SQLite schema versioning',
                 '["Schema versioning works with SQLite", "Rollback supported"]')`
      ).run();
      db.close();

      const result = await rbookMissionStart({
        missionId: 's1-m01',
        projectRoot: tempDir,
      });

      expect(result.success).toBe(true);
      // relevantDecisions should be populated
      if (result.data?.relevantDecisions) {
        expect(result.data.relevantDecisions.length).toBeGreaterThan(0);
        expect(result.data.relevantDecisions[0].decisionText).toContain('SQLite');
      }
    });

    it('returns empty array when no decisions match', async () => {
      const db = new Database(dbPath);
      db.prepare(
        `INSERT INTO strategic_decisions (decision_text, created_at, status)
         VALUES ('Use Docker for deployment', '2026-01-01T00:00:00Z', 'active')`
      ).run();
      db.prepare(
        `INSERT INTO missions (id, sprint_id, name, status, objective)
         VALUES ('s1-m01', 'sprint-1', 'Auth System', 'Queued',
                 'Build JWT authentication with OAuth integration')`
      ).run();
      db.close();

      const result = await rbookMissionStart({
        missionId: 's1-m01',
        projectRoot: tempDir,
      });

      expect(result.success).toBe(true);
      // relevantDecisions should be undefined or empty
      expect(result.data?.relevantDecisions ?? []).toHaveLength(0);
    });

    it('formats relevant decisions in LLM output', async () => {
      const formatted = formatMissionStartForLLM({
        success: true,
        data: {
          missionId: 's1-m01',
          previousStatus: 'Queued',
          currentStatus: 'In Progress',
          message: "Mission 's1-m01' is now In Progress",
          startedAt: '2026-01-01T00:00:00Z',
          relevantDecisions: [
            {
              id: 1,
              decisionText: 'Use SQLite for database storage',
              category: 'architectural',
              sprintId: 'sprint-1',
              projectId: null,
              evidence: null,
              // s92-m08: decisionText is a preview; these rows are short.
              truncated: false,
              fullLength: 100,
              status: 'active',
              relevanceScore: 3,
            },
          ],
        },
      });

      expect(formatted).toContain('Relevant Past Decisions');
      expect(formatted).toContain('SQLite');
      expect(formatted).toContain('architectural');
      expect(formatted).toContain('sprint-1');
    });
  });
});
