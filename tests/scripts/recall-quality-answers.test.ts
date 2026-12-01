// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises close-time answer checks on a seeded SQLite copy through production retrieval.
// ABOUTME: Corrupt pointers remain visible in the counts and never earn a correct-answer hit.
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { RbookDatabaseClient } from '../../src/tools/rbook/client';
import { HybridRetriever } from '../../src/tools/rbook/fts5-retriever';
import * as decisionLinks from '../../src/tools/rbook/decision-builds-on';
import * as extractor from '../../src/tools/rbook/record-link-extractor';
import * as storedTime from '../../src/tools/rbook/stored-time';
import {
  buildMissionSearchText,
  findRelevantDecisions,
} from '../../src/tools/rbook/relevance-surfacing';
import { captureToolCall } from '../../src/tools/rbook/tool-call-context';
import { seedRbookDb } from '../helpers/seedRbookDb';

const { buildLabels } = require('../../scripts/build-retrieval-labels');
const { measureAnswers } = require('../../scripts/recall-quality-answers');

const source = {
  RbookDatabaseClient,
  HybridRetriever,
  captureToolCall,
  buildMissionSearchText,
  findRelevantDecisions,
  moduleAt(name: string) {
    if (name === 'tools/rbook/decision-builds-on') return decisionLinks;
    if (name === 'tools/rbook/stored-time') return storedTime;
    throw new Error(`Unexpected production module ${name}`);
  },
};

it('checks the current head, prior evidence, and mission start without scoring foreign labels', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-answers-test-'));
  const originalClock = Date.now;
  const measuredAt = Date.now();
  const at = (offset: number) => new Date(measuredAt + offset).toISOString();
  const keywordSearch = HybridRetriever.prototype as unknown as { embedQuery(): Promise<null> };
  const embed = jest.spyOn(keywordSearch, 'embedQuery').mockResolvedValue(null);
  try {
    const databaseFile = seedRbookDb(root, { projectId: 'local' });
    const db = new Database(databaseFile);
    const decisions = [
      { id: 1, text: 'Quartz archive policy requires checksums.', status: 'archived', next: null },
      { id: 2, text: 'Quartz archive policy requires checksums.', status: 'superseded', next: 1 },
      { id: 3, text: 'Quartz archive policy requires checksums.', status: 'superseded', next: 2 },
      { id: 4, text: 'Unrelated missing successor.', status: 'superseded', next: 99 },
      { id: 5, text: 'Rotating terminal diagram.', status: 'superseded', next: 6 },
      { id: 6, text: 'Rotating terminal diagram.', status: 'superseded', next: 5 },
      { id: 7, text: 'No successor was recorded.', status: 'superseded', next: null },
      {
        id: 8,
        text: 'Quartz archive checksums retain auditability.',
        status: 'active',
        next: null,
      },
      { id: 9, text: 'Foreign scratch match.', status: 'active', next: null },
    ].map(({ id, text, status, next }) => ({
      id,
      decision_text: text,
      status,
      superseded_by: next,
      created_at: at(-20_000 + (id === 3 ? 0 : id) * 1000),
      project_id: id === 9 ? 'foreign' : 'local',
    }));
    const missions = [
      {
        id: 'measure-target',
        objective: 'Check quartz archive checksums following decision #1 and decision #2.',
        success_criteria: '["Follow decision #9 and preserve auditability."]',
        created_at: at(-5000),
        project_id: 'local',
      },
      {
        id: 'unknown-time',
        objective: 'Check quartz archive checksums following decision #1.',
        success_criteria: null,
        created_at: null,
        started_at: at(-5000),
        project_id: 'local',
      },
    ];
    try {
      // A damaged historical store can carry a dangling pointer even when the seed enforces FKs.
      db.pragma('foreign_keys = OFF');
      const insert = db.prepare(`INSERT INTO strategic_decisions
        (id, decision_text, status, superseded_by, created_at, project_id)
        VALUES (@id, @decision_text, @status, @superseded_by, @created_at, @project_id)`);
      for (const decision of decisions) insert.run(decision);
      db.prepare('UPDATE strategic_decisions SET evidence = ? WHERE id = 8').run(
        JSON.stringify([1, 2, 8, 9].map((id) => ({ type: 'decision', id: String(id) })))
      );
      db.prepare('UPDATE strategic_decisions SET evidence = ? WHERE id = 7').run('{broken json');
    } finally {
      db.close();
    }
    const corpus = {
      projectId: 'local',
      decisions,
      missions,
      learnings: [],
      collisionInventory: {
        strategic_decisions: decisions,
        learnings: [],
        constraints: [],
        next_steps: [],
        agent_feedback: [],
      },
    };
    const labels = buildLabels(corpus, extractor);

    const answer = await measureAnswers(source, databaseFile, corpus, labels, measuredAt);

    const scores = (name: string) =>
      answer.populations[name].map((unit: { score: number }) => unit.score);
    expect(scores('supersession')).toEqual([1, 1, 0, 0, 0]);
    expect(scores('supersededShown')).toEqual([0, 0, 0, 0, 0]);
    expect(scores('buildsOn')).toEqual([1, 0]);
    expect(scores('buildsOnEligible')).toEqual([1]);
    expect(answer.populations.mission).toEqual([
      expect.objectContaining({ score: 1, hits: 1, positives: 1 }),
    ]);
    expect(answer.integrity).toMatchObject({
      supersededWithoutPointer: 1,
      missingPointers: 1,
      cycles: 2,
      backwardsLinks: 2,
      maxHops: 2,
      malformedEvidence: 1,
      missionIneligiblePositives: 1,
      missionUnknownTime: 1,
    });
    expect(Date.now).toBe(originalClock);
    expect(
      await measureAnswers(source, databaseFile, corpus, labels, new Date(measuredAt).toISOString())
    ).toEqual(answer);
  } finally {
    embed.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
