// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises the tuning worker against a compiled archive and real SQLite slices.
// ABOUTME: Verifies recall is paired on the selected half and untuned queries stay held out.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const checkout = path.resolve(__dirname, '../..');

it('scores every registered option on the same tune units while holding out the others', async () => {
  const { buildCommit } = require('../../scripts/measure-recall-quality');
  const { labelHalf } = require('../../scripts/recall-quality-retrieval');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-tune-worker-test-'));
  try {
    const before = new Date(Date.now() - 5_000).toISOString();
    const after = new Date().toISOString();
    const decision = (id: number, decision_text: string, created_at: string) => ({
      id,
      decision_text,
      created_at,
      context_text: null,
      alternatives: null,
      consequences: null,
      deciders: null,
      sprint_id: null,
      superseded_by: null,
      project_id: 'fixture',
      status: 'active',
    });
    const citing = Array.from({ length: 8 }, (_, ordinal) =>
      decision(
        ordinal + 100,
        'File backup retention follows decision #11 and decision #12 and decision #13',
        after
      )
    );
    const decisions = [
      decision(11, 'Set the file backup retention checksum', before),
      {
        ...decision(12, 'Old file backup retention checksum', before),
        status: 'superseded',
        superseded_by: 11,
      },
      decision(13, 'Greenhouse orchids need humidity', before),
      ...citing,
    ];
    const missionId = ['test-work-1', 'test-work-2', 'test-work-3', 'test-work-4'].find(
      (rowId) => labelHalf('fixture', { kind: 'mission', rowId }) === 'test'
    );
    expect(missionId).toBeDefined();
    const corpus = {
      projectId: 'fixture',
      decisions,
      learnings: [],
      missions: [
        {
          id: missionId,
          created_at: after,
          started_at: after,
          project_id: 'fixture',
          objective: 'File backup retention follows decision #11',
          success_criteria: null,
        },
      ],
      sprints: [],
      collisionInventory: {
        strategic_decisions: decisions,
        learnings: [],
        constraints: [],
        next_steps: [],
        agent_feedback: [],
      },
    };
    const build = await buildCommit(checkout, 'HEAD', path.join(scratch, 'build'));
    const run = path.join(scratch, 'run');
    fs.mkdirSync(run);
    const input = path.join(run, 'input.json');
    const output = path.join(run, 'private.json');
    const configurations = [
      { keywordCap: 64, keywordSelection: 'first', poolMultiplier: 5, citationRankCap: 32 },
      { keywordCap: 16, keywordSelection: 'rarest', poolMultiplier: 20, citationRankCap: 10 },
    ];
    const score = (half: 'tune' | 'test') => {
      fs.writeFileSync(
        input,
        JSON.stringify({
          store: { projectId: corpus.projectId, corpus },
          builds: { baseline: build, candidate: build },
          half,
          configurations: half === 'tune' ? configurations : configurations.slice(0, 1),
        })
      );
      const worker = spawnSync(
        process.execPath,
        [path.join(checkout, 'scripts/tune-recall-quality-worker.js'), input, output],
        {
          cwd: run,
          timeout: 30_000,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            TMPDIR: run,
            RBOOK_CONFIG_DIR: path.join(scratch, 'isolated-config'),
          },
        }
      );
      expect(worker.stderr).toBe('');
      expect(worker.status).toBe(0);
      return JSON.parse(fs.readFileSync(output, 'utf8'));
    };
    const result = score('tune');
    const tune = citing.filter(
      ({ id }) => labelHalf(corpus.projectId, { kind: 'decision', rowId: id }) === 'tune'
    );
    expect(tune.length).toBeGreaterThan(0);
    expect(tune.length).toBeLessThan(citing.length);
    expect(Object.keys(result.baseline.recall)).toEqual(['searchR10']);
    const units = result.baseline.recall.searchR10;
    expect(units.map(({ id }: { id: string }) => JSON.parse(id)[0])).toEqual(
      tune.map(({ id }) => `decision:${id}`)
    );
    for (const arm of [result.baseline, ...result.candidates]) {
      expect(arm.recall.searchR10).toEqual(units);
      expect(arm.queryTimes.searchR10).toHaveLength(tune.length);
    }
    expect(units[0]).toMatchObject({
      found: [true, false, false],
      age: { under1Day: { found: [true, false, false] } },
    });
    const holdout = score('test');
    expect(holdout.candidates).toHaveLength(1);
    expect(holdout.baseline.recall).toEqual(holdout.candidates[0].recall);
    expect(holdout.baseline.recall.searchR10).toHaveLength(citing.length - tune.length);
    expect(holdout.baseline.recall.firstPromptR5).toHaveLength(citing.length - tune.length);
    expect(holdout.baseline.recall.laterPromptR3).toHaveLength(citing.length - tune.length);
    expect(holdout.baseline.recall.missionR5).toMatchObject([
      { half: 'test', hits: 1, positives: 1 },
    ]);
    const misses = holdout.candidates[0].missClasses as Record<string, number>;
    expect(misses).toEqual({
      supersededAtCutoff: citing.length - tune.length,
      noKeywordOverlap: citing.length - tune.length,
      outsideKeywordCap: 0,
      outsideCandidatePool: 0,
      bm25TopTenDisplaced: 0,
      inPoolBelowTen: 0,
      citationNeighborBelowTen: 0,
      missingSliceTarget: 0,
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);
