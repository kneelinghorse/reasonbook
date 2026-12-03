// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises the tuning worker against a compiled archive and real SQLite slices.
// ABOUTME: Verifies every unit is scored at both depths on each build, and shared rows are left out.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const checkout = path.resolve(__dirname, '../..');
const { sha } = require('../../scripts/retrieval-quality-fixture');
const {
  agreedLabels,
  unitCounts,
  withoutSharedRows,
} = require('../../scripts/tune-recall-quality-worker');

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
const learning = (id: number, content: string) => ({
  id,
  content,
  created_at: before,
  sprint_id: null,
  project_id: 'fixture',
  status: 'active',
});
const mission = (id: string, objective: string) => ({
  id,
  created_at: after,
  started_at: after,
  project_id: 'fixture',
  objective,
  success_criteria: null,
});
const range = (count: number, from = 0): number[] =>
  Array.from({ length: count }, (_, index) => from + index);
const cites = (ids: number[]): string => ids.map((id) => `decision #${id}`).join(' and ');

// Seventeen words no row holds: one more than the 16 keywords the first trial setting reads.
const fillers = range(17)
  .map((index) => `filler${index}x`)
  .join(' ');
const plain = range(8, 100).map((id) =>
  decision(id, `File backup retention follows ${cites([11, 12, 13])}`, after)
);
const decisions = [
  decision(11, 'Set the file backup retention checksum', before),
  {
    ...decision(12, 'Old file backup retention checksum', before),
    status: 'superseded',
    superseded_by: 11,
  },
  decision(13, 'Greenhouse orchids need humidity', before),
  // Seven positives that match the citing sentence, and five rows that match the other sentence of
  // the same citing text more strongly. Five positives fit a top ten on the full text, none a top
  // five on it, and five a top five on the sentence.
  ...range(7, 21).map((id) => decision(id, `Quartz ledger item${id}`, before)),
  ...range(5, 31).map((id) => decision(id, `Walnut cabinet walnut cabinet note${id}`, before)),
  decision(41, 'Copper relay housing', before),
  ...plain,
  decision(
    200,
    `Walnut cabinet walnut cabinet. Quartz ledger follows ${cites(range(7, 21))}.`,
    after
  ),
  decision(300, `${fillers}. Copper relay follows decision #41.`, after),
  decision(400, 'Granite anchor follows learning #1.', after),
];
const learnings = [
  learning(1, 'Granite anchor bolts hold'),
  learning(2, 'Label the breaker panel'),
  learning(3, 'Drain the compressor weekly'),
];
const corpus = {
  projectId: 'fixture',
  decisions,
  learnings,
  missions: [
    mission('test-work-1', 'File backup retention follows decision #11'),
    mission('test-work-2', `${fillers} copper relay follows decision #41`),
    // Its one target is a learning, so it is a labelled row and not a mission unit.
    mission('test-work-3', 'Granite anchor follows learning #1'),
  ],
  sprints: [],
  collisionInventory: {
    strategic_decisions: decisions,
    learnings,
    constraints: [],
    next_steps: [],
    agent_feedback: [],
  },
};
const eligibleDecisions = decisions.filter(
  ({ created_at, status }) => created_at === before && status !== 'superseded'
).length;

interface Unit {
  id: string;
  half: string;
  hits: number;
  positives: number;
  eligibleRows?: number;
  found?: boolean[];
}
interface Arm {
  recall: Record<string, Unit[]>;
  queryTimes: Record<string, number[]>;
  missClasses?: Record<string, number>;
}
const unitOf = (arm: Arm, surface: string, row: string, type = 'decision'): Unit => {
  const unit = arm.recall[surface].find(({ id }) => id === JSON.stringify([row, type]));
  if (!unit) throw new Error(`No ${surface} unit for ${row}`);
  return unit;
};

it('scores each build and every listed setting on all units, at both depths, with table sizes', async () => {
  const { buildCommit } = require('../../scripts/measure-recall-quality');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-tune-worker-test-'));
  try {
    const build = await buildCommit(checkout, 'HEAD', path.join(scratch, 'build'));
    const run = path.join(scratch, 'run');
    fs.mkdirSync(run);
    const input = path.join(run, 'input.json');
    const output = path.join(run, 'private.json');
    const configurations = [
      { keywordCap: 16, keywordSelection: 'first', poolMultiplier: 5, citationRankCap: 32 },
      { keywordCap: 16, keywordSelection: 'rarest', poolMultiplier: 20, citationRankCap: 10 },
    ];
    const score = (extra: Record<string, unknown> = {}) => {
      fs.writeFileSync(
        input,
        JSON.stringify({
          store: { projectId: corpus.projectId, corpus },
          builds: {
            baselines: [
              { name: 'release', ...build },
              { name: 'earlier', ...build },
            ],
            candidate: build,
          },
          configurations,
          ...extra,
        })
      );
      const worker = spawnSync(
        process.execPath,
        [path.join(checkout, 'scripts/tune-recall-quality-worker.js'), input, output],
        {
          cwd: run,
          timeout: 120_000,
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

    const result: { labels: unknown; baselines: Arm[]; candidates: Arm[] } = score();
    // Eleven search units: ten citing rows by decision targets and one by a learning target. The
    // third mission cites a learning alone, so there are two mission units.
    const units = { search: 11, mission: 2, hooks: 10 };
    expect(result.labels).toEqual({ units, removedUnits: { search: 0, mission: 0, hooks: 0 } });
    expect(result.baselines).toHaveLength(2);
    expect(result.candidates).toHaveLength(configurations.length);
    const [first, rarest] = result.candidates;
    const arms = [...result.baselines, ...result.candidates];
    for (const arm of arms) {
      // Every unit of both label halves, at top ten and at top five, on every build and setting.
      expect(arm.recall.searchR10.map(({ id }) => id)).toEqual(
        result.baselines[0].recall.searchR10.map(({ id }) => id)
      );
      expect(new Set(arm.recall.searchR10.map(({ half }) => half)).size).toBe(2);
      expect(arm.queryTimes.searchR10).toHaveLength(units.search);
      expect(arm.recall.searchR5).toHaveLength(units.search);
      expect(arm.recall.missionR5).toHaveLength(units.mission);
      expect(arm.recall.firstPromptR5).toHaveLength(units.hooks);
      expect(arm.recall.laterPromptR3).toHaveLength(units.hooks);
      // A plain citing row: decision 11 is found, 12 was superseded by then, 13 shares no word.
      expect(unitOf(arm, 'searchR10', 'decision:100')).toMatchObject({
        eligibleRows: eligibleDecisions,
        found: [true, false, false],
      });
      // Top ten is scored on the full text at ten: the five rows that match its first sentence
      // take five places and five of the seven positives the rest. Scored at five it would find
      // none. Top five is scored on the citing sentence at five: five of the seven, where the full
      // text would find none and a depth of ten all seven.
      expect(unitOf(arm, 'searchR10', 'decision:200')).toMatchObject({ positives: 7, hits: 5 });
      expect(unitOf(arm, 'searchR5', 'decision:200')).toMatchObject({ positives: 7, hits: 5 });
      // Eligible rows are counted in the table searched: three learnings, not the decisions.
      for (const surface of ['searchR10', 'searchR5'])
        expect(unitOf(arm, surface, 'decision:400', 'learning')).toMatchObject({
          eligibleRows: learnings.length,
          hits: 1,
        });
    }
    expect(eligibleDecisions).toBe(15);

    // The trial setting reaches the search and mission start. Reading the first 16 keywords finds
    // nothing behind seventeen absent words; the 16 rarest that occur do, as the defaults do.
    for (const baseline of result.baselines) {
      expect(unitOf(baseline, 'searchR10', 'decision:300').found).toEqual([true]);
      expect(baseline.recall.missionR5.map(({ hits }) => hits)).toEqual([1, 1]);
      expect(baseline.missClasses).toBeUndefined();
    }
    expect(unitOf(first, 'searchR10', 'decision:300').found).toEqual([false]);
    expect(unitOf(rarest, 'searchR10', 'decision:300').found).toEqual([true]);
    expect(first.recall.missionR5.map(({ hits }) => hits)).toEqual([1, 0]);
    expect(rarest.recall.missionR5.map(({ hits }) => hits)).toEqual([1, 1]);
    // The hooks do not read the setting.
    for (const hook of ['firstPromptR5', 'laterPromptR3'])
      expect(first.recall[hook]).toEqual(rarest.recall[hook]);

    const misses = {
      supersededAtCutoff: plain.length,
      noKeywordOverlap: plain.length,
      outsideKeywordCap: 0,
      outsideCandidatePool: 0,
      bm25TopTenDisplaced: 0,
      inPoolBelowTen: 2,
      citationNeighborBelowTen: 0,
      missingSliceTarget: 0,
    };
    expect(rarest.missClasses).toEqual(misses);
    expect(first.missClasses).toEqual({ ...misses, outsideKeywordCap: 1 });

    // A count runs no retrieval. Decision 13 and learning 1 are also rows of an already scored
    // store, so every unit that names one is left out, and counted by kind.
    const shared = path.join(run, 'shared.json');
    fs.writeFileSync(
      shared,
      JSON.stringify([sha('Greenhouse orchids need humidity'), sha('Granite anchor bolts hold')])
    );
    const cleaned = {
      units: { search: 2, mission: 2, hooks: 2 },
      removedUnits: { search: plain.length + 1, mission: 0, hooks: plain.length },
    };
    expect(score({ sharedHashes: shared, countOnly: true })).toEqual({
      projectId: 'fixture',
      labels: cleaned,
    });
    // A scoring run with the same exclusions scores the cleaned labels, not the full ones.
    const excluded: { labels: unknown; baselines: Arm[]; candidates: Arm[] } = score({
      sharedHashes: shared,
    });
    expect(excluded.labels).toEqual(cleaned);
    for (const arm of [...excluded.baselines, ...excluded.candidates]) {
      expect(arm.recall.searchR10.map(({ id }) => JSON.parse(id)[0])).toEqual([
        'decision:200',
        'decision:300',
      ]);
      expect(arm.recall.firstPromptR5).toHaveLength(cleaned.units.hooks);
      expect(arm.recall.missionR5).toHaveLength(cleaned.units.mission);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}, 240_000);

describe('leaving out units that share a row with an already scored store', () => {
  const query = (rowId: number, positiveIds: string[], kind = 'decision') => ({
    id: `${kind}:${rowId}`,
    kind,
    rowId,
    positiveIds,
  });
  const store = {
    decisions: [
      { id: 1, decision_text: 'Own target' },
      { id: 2, decision_text: 'Copied target' },
      { id: 3, decision_text: 'Copied citing row' },
      { id: 4, decision_text: 'Own citing row' },
    ],
    learnings: [
      { id: 1, content: 'Own lesson' },
      { id: 2, content: 'Copied lesson' },
      { id: 5, content: 'Copied citing lesson' },
    ],
  };
  const shared = new Set(
    ['Copied target', 'Copied citing row', 'Copied lesson', 'Copied citing lesson'].map(sha)
  );
  const positives = (queries: Array<{ positiveIds: string[] }>): string[][] =>
    queries.map(({ positiveIds }) => positiveIds);

  it('removes a unit for its citing row or for any one of its positives', () => {
    const queries = [
      query(4, ['d:1', 'l:1']), // nothing shared: both units stay
      query(4, ['d:1', 'd:2', 'l:1']), // one decision positive shared: the decision unit goes
      query(4, ['d:2', 'l:2']), // both units go, and the row with them
      query(3, ['d:1', 'l:1']), // the citing decision is shared: both units go
      query(5, ['d:1'], 'learning'), // the citing learning is shared: its unit goes
    ];
    expect(unitCounts(queries)).toEqual({ search: 9, mission: 0, hooks: 5 });
    const cleaned = withoutSharedRows(store, queries, shared);
    expect(positives(cleaned)).toEqual([['d:1', 'l:1'], ['l:1']]);
    // Before minus after is the count removed: six search units and four hook units.
    expect(unitCounts(cleaned)).toEqual({ search: 3, mission: 0, hooks: 1 });
  });

  it('judges a mission by its decision targets alone', () => {
    const queries = [
      query(7, ['d:1'], 'mission'), // its own decision target: stays
      query(8, ['d:2'], 'mission'), // a shared decision target: goes
      query(9, ['d:1', 'l:2'], 'mission'), // a shared learning target is no part of its unit
      query(10, ['l:2'], 'mission'), // a learning target alone was never a unit
    ];
    expect(unitCounts(queries)).toEqual({ search: 0, mission: 3, hooks: 0 });
    const cleaned = withoutSharedRows(store, queries, shared);
    expect(positives(cleaned)).toEqual([['d:1'], ['d:1', 'l:2'], ['l:2']]);
    expect(unitCounts(cleaned)).toEqual({ search: 0, mission: 2, hooks: 0 });
  });

  it('changes nothing when no row is shared', () => {
    const queries = [query(4, ['d:1', 'd:2'])];
    expect(withoutSharedRows(store, queries, new Set())).toBe(queries);
    expect(unitCounts(queries)).toEqual({ search: 1, mission: 0, hooks: 1 });
  });
});

it('refuses baseline builds whose extractors label a store differently', () => {
  // Each baseline is paired with the same candidate runs; two label sets cannot both be paired.
  const labels = [{ id: 'decision:1', positiveIds: ['d:2'] }];
  expect(agreedLabels([labels, structuredClone(labels)])).toBe(labels);
  expect(() => agreedLabels([labels, [{ id: 'decision:1', positiveIds: ['d:2', 'd:3'] }]])).toThrow(
    /label this store differently/
  );
  expect(() => agreedLabels([labels, []])).toThrow(/label this store differently/);
});
