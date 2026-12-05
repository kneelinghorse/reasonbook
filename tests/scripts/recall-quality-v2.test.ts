// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The recall report's v2 cells and close-clock replay on compiled builds and real slices.
// ABOUTME: A sharded run must equal an unsharded one, and no row text may reach the report.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import { RBOOK_SCHEMA } from '../../src/tools/rbook/schema';
import { resolveConfigDirectory } from '../../src/intelligence/legacy-compat';

const checkout = path.resolve(__dirname, '../..');
const { buildCommit, measureSnapshot } = require('../../scripts/measure-recall-quality');
const {
  fixedLabels,
  loadBuild,
  measureRetrieval,
  measureStore,
} = require('../../scripts/recall-quality-retrieval');
const { measureCells, replayCaveats } = require('../../scripts/recall-quality-cells');
const { v2Labels } = require('../../scripts/recall-quality-labels');
const { ledgerEntry, measurementTrend } = require('../../scripts/recall-quality-report');
const { captureStores } = require('../../scripts/recall-quality-snapshot');
const { runWorkers } = require('../../scripts/recall-quality-workers');
const { sha } = require('../../scripts/retrieval-quality-fixture');

const dayMs = 86_400_000;
const now = Date.now();
const at = (daysAgo: number): string => new Date(now - daysAgo * dayMs).toISOString();
const decision = (id: number, decision_text: string, created_at: string, extra = {}) => ({
  id,
  decision_text,
  created_at,
  context_text: null,
  alternatives: null,
  consequences: null,
  deciders: null,
  sprint_id: null,
  superseded_by: null,
  evidence: null,
  project_id: 'fixture',
  status: 'active',
  ...extra,
});

let scratch: string;
let build: { root: string; commit: string; buildHash: string };
beforeAll(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-v2-test-'));
  build = await buildCommit(checkout, 'HEAD', path.join(scratch, 'build'));
}, 120_000);
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

interface CellUnit {
  id: string;
  sentence: boolean;
  labelled: number;
  ageDays: number[];
  superseded: boolean[];
  replayAgeDays: number[];
  replaySuperseded: boolean[];
  cells: Record<string, boolean[] | null>;
  replay: Record<string, boolean[] | null>;
}

it('queries v1 full-text top five independently and scores v2 missions through mission start', async () => {
  const decisions = [
    decision(11, 'Backup checksum retention policy', at(30)),
    decision(12, 'Replaced backup retention policy', at(29), {
      status: 'superseded',
      superseded_by: 13,
    }),
    decision(13, 'Archived topic remains returnable', at(28), { status: 'archived' }),
    decision(21, 'Plan overview. Backup retention follows decision #11.', at(3)),
  ];
  const learnings = [
    {
      id: 31,
      content: 'A useful backup lesson',
      created_at: at(10),
      status: 'active',
      project_id: 'fixture',
    },
  ];
  const mission = {
    id: 'fixture-m01',
    objective: 'Backup checksum work applies decision #11.',
    success_criteria: JSON.stringify(['Retention follows learning #31.', 42]),
    started_at: at(2),
    created_at: at(4),
    project_id: 'fixture',
  };
  const corpus = {
    projectId: 'fixture',
    decisions,
    learnings,
    missions: [mission],
    sprints: [],
    collisionInventory: {
      strategic_decisions: decisions,
      learnings,
      constraints: [],
      next_steps: [],
      agent_feedback: [],
    },
  };
  const source = loadBuild(build.root);
  const v1 = fixedLabels(corpus, source);
  const citing = v1.queries.find(({ kind }: { kind: string }) => kind === 'decision');
  expect(citing.full).not.toBe(citing.cite);
  const search = jest.spyOn(source.HybridRetriever.prototype, 'search');
  try {
    // Give the positive only to the independent call at top five on the full text.
    search.mockImplementation((...args: unknown[]) => {
      const [text, { limit }] = args as [string, { limit: number }];
      return Promise.resolve(
        text === citing.full && limit === 5 ? [{ type: 'decision', id: 11 }] : []
      );
    });
    const { recall, queryTimes } = await measureRetrieval(source, corpus, v1);
    expect(recall.searchR10).toMatchObject([{ hits: 0 }]);
    expect(recall.searchR5).toMatchObject([{ hits: 0 }]);
    expect(recall.searchFullR5).toMatchObject([{ hits: 1, eligibleRows: 2 }]);
    expect(queryTimes.searchFullR5).toHaveLength(1);
    // The archived row is eligible, the superseded row is excluded, and the citing decision
    // is in the mission's slice (but not in its own slice).
    expect(recall.missionR5).toMatchObject([{ eligibleRows: 3 }]);
  } finally {
    search.mockRestore();
  }

  const v2 = v2Labels(corpus, source, v1, fixedLabels);
  const text = 'Backup checksum work applies decision #11. Retention follows learning #31.';
  const productionSearch = jest.spyOn(source.HybridRetriever.prototype, 'search');
  const missionSearchText = jest.spyOn(source, 'buildMissionSearchText');
  const relevant = jest.spyOn(source, 'findRelevantDecisions');
  try {
    const scored = await measureCells(source, corpus, v2.queries, { clockMs: now });
    expect(missionSearchText).toHaveBeenCalledTimes(1);
    expect(missionSearchText).toHaveBeenCalledWith(mission.objective, mission.success_criteria);
    expect(relevant).toHaveBeenCalledTimes(1);
    expect(relevant).toHaveBeenCalledWith(expect.anything(), text);
    expect(productionSearch).toHaveBeenCalledWith(text, {
      types: ['decision'],
      limit: 5,
      recencyDecayDays: 120,
      citationRecall: true,
    });
    const missionUnit = (type: string) =>
      scored.find(({ id }: CellUnit) => id === JSON.stringify(['mission:fixture-m01', type]));
    const decisionUnit = missionUnit('decision');
    const learningUnit = missionUnit('learning');
    expect(decisionUnit).toMatchObject({ eligibleRows: 3, cells: { missionObjectiveR5: [true] } });
    expect(decisionUnit.replay).not.toHaveProperty('missionObjectiveR5');
    expect(learningUnit.cells).not.toHaveProperty('missionObjectiveR5');
  } finally {
    productionSearch.mockRestore();
    missionSearchText.mockRestore();
    relevant.mockRestore();
  }
}, 120_000);

it('searches again at the close clock on a store without the citing row, and counts what changed', async () => {
  const decisions = [
    decision(11, 'Set the file backup retention checksum', at(120)),
    decision(12, 'Rotate the signing keys every quarter', at(45)),
    decision(13, 'Hash archives with the older digest', at(40), {
      superseded_by: 14,
      status: 'superseded',
    }),
    // The later decision is the citing row of the one it replaced.
    decision(14, 'Hash archives with the newer digest instead', at(10)),
    decision(20, 'File backup retention follows decision #11. Keys follow decision 12.', at(2)),
    // A later row that cites the citing row above and one of its positives.
    decision(21, 'Backup review of decision #20 and decision #11.', at(1)),
    // Its one positive is known only from an evidence link, so it has no citing sentence.
    decision(22, 'Signing keys move to the vault', at(1), {
      evidence: JSON.stringify([{ type: 'decision', id: 12 }]),
    }),
  ];
  const corpus = {
    projectId: 'fixture',
    decisions,
    learnings: [],
    missions: [],
    sprints: [],
    collisionInventory: {
      strategic_decisions: decisions,
      learnings: [],
      constraints: [],
      next_steps: [],
      agent_feedback: [],
    },
  };
  const source = loadBuild(build.root);
  const v1 = fixedLabels(corpus, source);
  const v2 = v2Labels(corpus, source, v1, fixedLabels);
  expect(v2.queries.map(({ id }: { id: string }) => id)).toEqual([
    'decision:14',
    'decision:20',
    'decision:21',
    'decision:22',
  ]);

  const seen: Array<{ query: string; rows: number[]; linksToCitingRow: number }> = [];
  // The clock every search ran under: ranking by recency reads it.
  const clocks: number[] = [];
  const retriever = source.HybridRetriever.prototype;
  const search = retriever.search;
  retriever.search = function (this: unknown, ...given: unknown[]) {
    clocks.push(Date.now());
    return search.apply(this, given);
  };
  let units: CellUnit[];
  try {
    units = await measureCells(source, corpus, v2.queries, {
      clockMs: now,
      inspect: ({ query, slice }: { query: { id: string; rowId: number }; slice: any }) => {
        seen.push({
          query: query.id,
          rows: slice.db.prepare('SELECT id FROM strategic_decisions ORDER BY id').pluck().all(),
          linksToCitingRow: slice.db
            .prepare(`SELECT COUNT(*) FROM record_links WHERE to_kind = 'decision' AND to_id = ?`)
            .pluck()
            .get(query.rowId),
        });
      },
    });
  } finally {
    retriever.search = search;
  }
  // At the close clock the store holds every other row, the later ones included, and the citing
  // row is gone: row 21's reference to decision 20 resolves to nothing in 20's own replay.
  const replayOf20 = seen.find(({ query }) => query === 'decision:20');
  expect(replayOf20).toEqual({
    query: 'decision:20',
    rows: [11, 12, 13, 14, 21, 22],
    linksToCitingRow: 0,
  });
  // Each row is searched at its own citing time, then again at the close clock, in turn.
  const turns = clocks.filter((clock, index) => clock !== clocks[index - 1]);
  expect(turns).toEqual(v2.queries.flatMap(({ cutoff }: { cutoff: number }) => [cutoff, now]));
  expect(Date.now()).toBeGreaterThanOrEqual(now);

  const unit = (row: number): CellUnit => {
    const found = units.find(({ id }) => id === JSON.stringify([`decision:${row}`, 'decision']));
    if (!found) throw new Error(`No unit for decision ${row}`);
    return found;
  };
  // Decision 20: positives 11 (cited with "#") and 12 (a plain mention), both found at both clocks.
  expect(unit(20)).toMatchObject({
    sentence: true,
    labelled: 2,
    superseded: [false, false],
    replaySuperseded: [false, false],
    cells: { fullTop10: [true, true], maskedSentenceTop5: [true, true] },
    replay: { fullTop10: [true, true] },
  });
  expect(unit(20).ageDays.map(Math.round)).toEqual([118, 43]);
  expect(unit(20).replayAgeDays.map(Math.round)).toEqual([120, 45]);
  // Decision 13 was still current when decision 14 was written, and is superseded by the close
  // clock: the citing-time cells score it, the replay leaves it out.
  expect(unit(14)).toMatchObject({
    sentence: false,
    superseded: [false],
    replaySuperseded: [true],
    cells: { fullTop10: [true], sentenceTop5: null, maskedSentenceTop5: null },
    replay: { fullTop10: [false], maskedSentenceTop5: null },
  });
  expect(unit(22)).toMatchObject({ sentence: false, cells: { sentenceTop10: null } });

  const { citationCandidates } = source.moduleAt('tools/rbook/decision-citations');
  expect(replayCaveats(corpus, v2.queries, citationCandidates, v1.queries)).toEqual({
    // Row 21 is a decision whose text cites both decision 20 and its positive 11.
    citedWithPositive: 1,
    bareLinksToCitingRows: 0,
    sharingAnId: 0,
    // Decision 13 is known to decision 14 from the supersedes link alone.
    supersedesOnlyPositives: 1,
  });
}, 120_000);

it('counts the replay’s caveats by what the store can do, not by what a row merely mentions', async () => {
  const decisions = [
    decision(11, 'Set the file backup retention checksum', at(30)),
    decision(20, 'File backup retention follows decision #11.', at(5)),
    // "#20" names no kind. It resolves to decision 20 while no other row holds that number.
    decision(21, 'Backups were reviewed again. See #20.', at(4)),
    decision(31, 'Another choice follows decision #11.', at(3)),
    decision(32, 'A later note. See #31.', at(2)),
    // It names decision 20 and its positive without "#". The stored links, which the search
    // follows, hold neither, so this row is no path either.
    decision(33, 'Backup review of decision 20 and decision 11.', at(1.5)),
  ];
  const lesson = (id: number, content: string, daysAgo: number) => ({
    id,
    content,
    created_at: at(daysAgo),
    sprint_id: null,
    project_id: 'fixture',
    status: 'active',
  });
  const learnings = [
    lesson(31, 'A lesson that shares a number with a decision', 1),
    // A learning whose text cites decision 20 and its positive. A search for decisions never
    // starts from a learning, so this is no path to decision 11.
    lesson(40, 'A lesson on decision #20 and decision #11.', 1),
  ];
  const corpus = {
    projectId: 'fixture',
    decisions,
    learnings,
    missions: [],
    sprints: [],
    collisionInventory: {
      strategic_decisions: decisions,
      learnings,
      constraints: [],
      next_steps: [],
      agent_feedback: [],
    },
  };
  const source = loadBuild(build.root);
  const v1 = fixedLabels(corpus, source);
  const v2 = v2Labels(corpus, source, v1, fixedLabels);
  const { citationCandidates } = source.moduleAt('tools/rbook/decision-citations');
  expect(replayCaveats(corpus, v2.queries, citationCandidates, v1.queries)).toEqual({
    // Row 21 cites decision 20 and none of its positives; learning 40 cites both, in another
    // table; row 33 names both in words only.
    citedWithPositive: 0,
    bareLinksToCitingRows: 2,
    // Decision 31 and learning 31 share a number. The count says so and no more: in decision
    // 31's own replay "#31" cannot move to the learning, which is later than the row that wrote it.
    sharingAnId: 1,
    supersedesOnlyPositives: 0,
  });
});

it('scores the real-use cell on the sentence without its ids, and each unit by its own sentence', async () => {
  // Five-digit ids, as a large store has: with two digits the id in the query led nowhere here.
  const [target, mention, citing, twoTypes, lesson] = [84_011, 84_035, 84_040, 84_041, 84_005];
  const decisions = [
    decision(target, 'Set the file backup retention checksum', at(30)),
    // An id in a query works as a word: it matches a row that mentions the id, and that row's
    // citation leads to the record.
    decision(mention, `Delta epsilon. See #${target}`, at(10)),
    // Its sentence shares no word with the target, and only the id with the row above.
    decision(citing, `Unrelated zeta words follow decision #${target}.`, at(2)),
    // One unit per target type: the learning is cited in the text, the decision only by a link.
    decision(twoTypes, `Zeta words again, see learning #${lesson}.`, at(1), {
      evidence: JSON.stringify([{ type: 'decision', id: target }]),
    }),
  ];
  const learnings = [
    {
      id: lesson,
      content: 'Zeta words carry a lesson',
      created_at: at(20),
      sprint_id: null,
      project_id: 'fixture',
      status: 'active',
    },
  ];
  const corpus = {
    projectId: 'fixture',
    decisions,
    learnings,
    missions: [],
    sprints: [],
    collisionInventory: {
      strategic_decisions: decisions,
      learnings,
      constraints: [],
      next_steps: [],
      agent_feedback: [],
    },
  };
  const source = loadBuild(build.root);
  const v2 = v2Labels(corpus, source, fixedLabels(corpus, source), fixedLabels);
  const units: CellUnit[] = await measureCells(source, corpus, v2.queries, { clockMs: now });
  const unit = (row: number, type: string): CellUnit => {
    const found = units.find(({ id }) => id === JSON.stringify([`decision:${row}`, type]));
    if (!found) throw new Error(`No ${type} unit for decision ${row}`);
    return found;
  };
  // With its id the sentence reaches the target; without it, nothing in the sentence does.
  expect(unit(citing, 'decision')).toMatchObject({
    sentence: true,
    cells: { sentenceTop5: [true], maskedSentenceTop5: [false] },
  });
  expect(unit(twoTypes, 'learning')).toMatchObject({
    sentence: true,
    cells: { sentenceTop5: [true], maskedSentenceTop5: [true] },
  });
  expect(unit(twoTypes, 'decision')).toMatchObject({
    sentence: false,
    cells: { fullTop10: [expect.any(Boolean)], sentenceTop5: null, maskedSentenceTop5: null },
  });
}, 120_000);

type Measure = (options?: Record<string, unknown>) => Promise<any>;
const witness = 'PRIVATE_WITNESS';
// Five digits, the most a plain mention may have, and far from any count or score here.
const BASE = 84_000;

interface Staged {
  measure: Measure;
  snapshot: { stores: unknown[] };
}
/** Stage one registered store, filled by `fill`, with a function that measures the staging. */
async function stagedStore(label: string, fill: (db: Database.Database) => void): Promise<Staged> {
  const operatorConfig = resolveConfigDirectory(
    { RBOOK_CONFIG_DIR: path.join(scratch, `${label}-config`) },
    os.homedir()
  );
  fs.mkdirSync(operatorConfig);
  const registryFile = path.join(operatorConfig, 'project-graph.sqlite');
  const storeRoot = path.join(scratch, `${label}-project`);
  const file = path.join(storeRoot, 'rbook/db/rbook.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const graph = new Database(registryFile);
  graph.exec(
    'CREATE TABLE projects(project_id TEXT, name TEXT, store_path TEXT, archived_at TEXT)'
  );
  graph.prepare('INSERT INTO projects VALUES(?,?,?,NULL)').run('fixture', 'Fixture', storeRoot);
  graph.close();
  const db = new Database(file);
  db.exec(RBOOK_SCHEMA);
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES('project_id','fixture')").run();
  fill(db);
  db.close();
  const snapshotRoot = path.join(scratch, `${label}-snapshot`);
  fs.mkdirSync(snapshotRoot);
  const snapshot = await captureStores({ registry: registryFile, scratch: snapshotRoot });
  let run = 0;
  const measure: Measure = (options = {}) =>
    measureSnapshot({
      checkout,
      snapshot,
      baseline: build,
      candidate: build,
      measuredAt: new Date(now).toISOString(),
      since: at(1),
      includeFrozen: false,
      hookSamples: 1,
      env: { ...process.env, RBOOK_CONFIG_DIR: operatorConfig },
      scratch: path.join(scratch, `${label}-run-${run++}`),
      ...options,
    });
  return { measure, snapshot };
}
const insertDecision = (db: Database.Database) =>
  db.prepare(
    'INSERT INTO strategic_decisions(id,decision_text,created_at,status,evidence,superseded_by) VALUES(?,?,?,?,?,?)'
  );

describe('a whole measurement on a store large enough to shard', () => {
  let report: Measure;
  let staged: Staged;

  beforeAll(async () => {
    staged = await stagedStore('whole', (db) => {
      const insert = insertDecision(db);
      // 420 rows put the store over one shard's 400. Each topic word is its row's alone. The
      // first row is 95 days old, so its age band depends on the clock it is read at.
      for (let id = 1; id <= 400; id++)
        insert.run(
          BASE + id,
          `${witness} topic${id} background choice`,
          at(id === 1 ? 95 : 150),
          'active',
          null,
          null
        );
      const cite = (id: number, text: string, daysAgo: number, evidence: string | null = null) =>
        insert.run(BASE + id, `${witness} ${text}`, at(daysAgo), 'active', evidence, null);
      for (let id = 401; id <= 418; id++) {
        const target = BASE + (id - 400);
        // Half cite with "#", half with a plain mention that only v2 reads.
        const reference = id % 2 ? `decision #${target}` : `decision ${target}`;
        cite(id, `topic${id - 400} review follows ${reference}.`, 20 - (id - 400));
      }
      cite(419, 'vault notes', 1, JSON.stringify([{ type: 'decision', id: BASE + 30 }]));
      cite(420, `topic40 again follows decision #${BASE + 40}.`, 0.5);
    });
    report = staged.measure;
  }, 120_000);

  it('merges a store’s shards into the unsharded sequence of units, cell by cell', async () => {
    // The report holds aggregates only, and a seeded interval of scores that are all 0 or 1 can
    // be the same in two orders. So the workers' own units are compared here, order included.
    const inputs = {
      builds: { baseline: build, candidate: build },
      measuredAt: new Date(now).toISOString(),
      hookSamples: 1,
      clock: new Date(now).toISOString(),
    };
    const scored = async (shards: number) => {
      const folder = path.join(scratch, `workers-${shards}`);
      fs.mkdirSync(folder);
      const [store] = await runWorkers(staged.snapshot.stores, folder, inputs, { shards });
      return store;
    };
    const one = await scored(1);
    // 420 rows are two shards, whatever larger maximum is asked for.
    const two = await scored(2);
    expect(fs.readdirSync(path.join(scratch, 'workers-2')).sort()).toEqual([
      'store-0-shard-0',
      'store-0-shard-1',
    ]);
    for (const side of ['baseline', 'candidate']) {
      expect(two[side].recall).toEqual(one[side].recall);
      expect(two[side].productionHooks).toEqual(one[side].productionHooks);
      expect(two[side].cells).toEqual(one[side].cells);
      expect(two[side].answers).toEqual(one[side].answers);
    }
    // Twenty cell units of which some are found and some not, and ten search units.
    expect(one.candidate.cells).toHaveLength(20);
    expect(one.candidate.recall.searchR10).toHaveLength(10);
    expect(
      new Set(one.candidate.cells.map(({ cells }: CellUnit) => cells.fullTop10?.[0])).size
    ).toBe(2);
  }, 300_000);

  it('gives the same figures sharded as unsharded, intervals included', async () => {
    const unsharded = await report({ shards: 1 });
    const sharded = await report({ shards: 2 });
    expect(unsharded.run.shards).toBe(1);
    expect(sharded.run.shards).toBe(2);
    for (const block of [
      'recall',
      'productionHooks',
      'answers',
      'v2',
      'guards',
      'stores',
      'summary',
    ])
      expect(sharded[block]).toEqual(unsharded[block]);
    // v1: the ten rows that cite with "#". v2 adds nine plain mentions and one evidence link.
    expect(unsharded.recall.pooled.all.searchR10.candidate).toMatchObject({ units: 10 });
    expect(unsharded.productionHooks.pooled.laterPrompt.emitted.candidate).toMatchObject({
      units: 10,
    });
    expect(unsharded.v2.cells.fullTop10.candidate).toMatchObject({ units: 20 });
    expect(unsharded.v2.cells.maskedSentenceTop5.candidate).toMatchObject({ units: 19 });
    expect(unsharded.v2.labels.sources).toMatchObject({
      v1: { rows: 10 },
      textWithPlainMentions: { rows: 19 },
      evidence: { rows: 1, positives: 1 },
    });
  }, 300_000);

  it('reports a build paired with itself as unchanged, with its rules, guards and summary', async () => {
    const first = await report({ shards: 2 });
    expect(first.schemaVersion).toBe(2);
    // A change to the label rule's source moves the v2 series, so its hash is in the report.
    expect(first.labelRule).toEqual({
      v1: 'v1: citations the production parser accepts',
      v2: expect.stringMatching(/^v2: /),
      v2Source: {
        'scripts/recall-quality-labels.js': sha(
          fs.readFileSync(path.join(checkout, 'scripts/recall-quality-labels.js'))
        ),
      },
    });
    expect(Object.keys(first.extractorSources).sort()).toEqual([
      'src/tools/rbook/decision-citations.ts',
      'src/tools/rbook/errors.ts',
      'src/tools/rbook/record-link-extractor.ts',
      'src/tools/rbook/stored-time.ts',
      'src/tools/rbook/terminal-status.ts',
    ]);
    for (const hash of Object.values(first.extractorSources))
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    // Nineteen positives were over 130 days old when cited. The first row was 76 days old.
    const band = first.v2.oldBands.over90Days.fullTop10;
    expect(band.paired).toMatchObject({ units: 19, mean: 0 });
    expect(band.power.statement).toMatch(/^no paired change observed; /);
    expect(first.v2.oldBands['30To90Days'].fullTop10.paired).toMatchObject({ units: 1, mean: 0 });
    expect(first.v2.oldBands['30To90Days'].maskedSentenceTop5.power.statement).toMatch(
      /^no paired change observed; cannot detect a 10-point change/
    );
    expect(first.v2.replay.withinUnit.fullTop10.change.units).toBe(20);
    // At the measurement clock that row is 95 days old, so no replay unit is in the younger band.
    expect(first.v2.replay.byAge['30To90Days'].fullTop10.candidate).toBeNull();
    expect(first.v2.replay.byAge.over90Days.fullTop10.candidate.units).toBe(20);
    expect(first.guards.failed).toEqual([]);
    expect(first.guards.searchR10.stores).toEqual([{ name: 'Fixture', units: 10, guard: 'none' }]);
    // Every unit's target table held over 400 eligible rows, so none is in the small-table stratum.
    for (const depth of ['searchR10', 'searchR5'])
      expect(first.guards[depth].smallTables).toEqual({ units: 0, guard: 'unavailable' });
    // Ten units: no store and no stratum is large enough for a guard, and the line says so.
    expect(first.guards.guarded).toBe(0);
    expect(first.summary).toMatch(/^No store or stratum had enough units to be guarded\. /);
    expect(first.run).toMatchObject({ shards: 2, cpus: os.cpus().length });
    expect(first.run.loadAverage1m).toEqual(expect.any(Number));
    expect(first.run.scoringSeconds).toBeGreaterThan(0);

    // No row text, row id or path reaches the report, the ledger line or the trend. Numbers are
    // compared as numbers: a digit pattern would also match hashes and timings by chance.
    const entry = ledgerEntry(first, 'sprint-fixture', 'close');
    const found = { strings: [] as string[], numbers: [] as number[], keys: [] as string[] };
    const walk = (value: unknown): void => {
      if (typeof value === 'string') found.strings.push(value);
      else if (typeof value === 'number') found.numbers.push(value);
      else if (value && typeof value === 'object')
        for (const [key, inner] of Object.entries(value)) {
          found.keys.push(key);
          walk(inner);
        }
    };
    walk([first, entry, measurementTrend(entry, entry)]);
    expect(found.strings.join('\n')).not.toMatch(
      new RegExp(`${witness}|topic\\d|(?:decision|learning|mission):\\S|^[dl]:\\d`, 'm')
    );
    expect(found.numbers.filter((value) => value > BASE && value <= BASE + 420)).toEqual([]);
    expect(found.keys.join(' ')).not.toMatch(
      /\b(?:rowId|positiveIds|retrievedIds|decision_text|sourcePath|order)\b/
    );
    // A row id written as text or used as a key, and any path into the staged store or scratch.
    const idToken = /\b84[0-4]\d\d\b/;
    const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const privatePath = new RegExp(
      [path.basename(scratch), os.homedir(), 'whole-project', 'rbook/db', '.sqlite']
        .map(literal)
        .join('|')
    );
    for (const text of [...found.strings, ...found.keys]) {
      expect(text).not.toMatch(idToken);
      expect(text).not.toMatch(privatePath);
    }
    expect(entry).toMatchObject({ schemaVersion: 2, v2: { labelRule: first.v2.labelRule } });
    expect(entry.v2.cells.maskedSentenceTop5).toEqual({ units: 19, mean: expect.any(Number) });
  }, 300_000);

  it('scores only rows created at or before a cut-off, and the replay at that clock', async () => {
    // Nine of the twenty citing rows were written more than 10.5 days ago.
    const earlier = await report({ shards: 1, cutoff: at(10.5) });
    expect(earlier.cutoff).toBe(at(10.5));
    expect(earlier.recall.pooled.all.searchR10.candidate.units).toBe(5);
    expect(earlier.v2.cells.fullTop10.candidate.units).toBe(9);
    expect(earlier.v2.replay.clock).toBe(at(10.5));
    expect(earlier.rules.cutoff).toMatch(/created at or before it/);
    // The workers read the replay at the same clock: there the first row is 84.5 days old.
    expect(earlier.v2.replay.byAge['30To90Days'].fullTop10.candidate.units).toBe(1);
    expect(earlier.v2.replay.byAge.over90Days.fullTop10.candidate.units).toBe(8);
    // A cut-off is a time at or before the measurement.
    await expect(report({ cutoff: at(-1) })).rejects.toThrow(/cut-off/);
    await expect(report({ cutoff: 'yesterday' })).rejects.toThrow(/cut-off/);
  }, 300_000);
});

it('refuses to record a measurement that has a cut-off', () => {
  // A cut-off reproduces an earlier close. It is evidence, never a new point of the series.
  const refused = spawnSync(
    process.execPath,
    [
      path.join(checkout, 'scripts/measure-recall-quality.js'),
      ...['--baseline', 'HEAD', '--candidate', 'HEAD'],
      ...['--registry', path.join(scratch, 'no-registry.sqlite')],
      ...['--since', at(2), '--until', at(1)],
      ...['--output', path.join(scratch, 'never-written.json')],
      ...['--sprint', 'sprint-1', '--record', 'close'],
    ],
    { encoding: 'utf8' }
  );
  expect(refused.status).toBe(1);
  expect(refused.stderr).toBe(
    'Recall quality measurement failed: A measurement with a cut-off cannot be recorded\n'
  );
  expect(fs.existsSync(path.join(scratch, 'never-written.json'))).toBe(false);
});

it('refuses stores that would be reported under one name before any worker runs', async () => {
  const since = at(1);
  const measuredAt = new Date(now).toISOString();
  const run = path.join(scratch, 'colliding');
  // Two stores share a name, so each gets its id; a third store's own name is one of the results.
  const stores = [
    { projectId: 'a', name: 'Same' },
    { projectId: 'b', name: 'Same' },
    { projectId: 'c', name: 'Same (a)' },
  ];
  await expect(
    measureSnapshot({
      checkout,
      scratch: run,
      baseline: build,
      candidate: build,
      since,
      measuredAt,
      snapshot: {
        stores,
        registered: 3,
        skipped: [],
        use: { window: { since, until: measuredAt } },
      },
    })
  ).rejects.toThrow(/reported under one name/);
  // The guards would have refused the same names, but only after every store was scored.
  expect(fs.readdirSync(run)).toEqual([]);
});

describe('a store whose decision table is small', () => {
  let report: Measure;
  let snapshot: Staged['snapshot'];
  beforeAll(async () => {
    ({ measure: report, snapshot } = await stagedStore('small', (db) => {
      const insert = insertDecision(db);
      // 45 decisions that were current when the citing rows were written, and 5 superseded long
      // before: 50 rows, of which a search returned 45. The second was replaced five hours ago.
      for (let id = 1; id <= 45; id++)
        insert.run(
          BASE + id,
          `${witness} topic${id} background choice`,
          at(150),
          id === 2 ? 'superseded' : 'active',
          null,
          id === 2 ? BASE + 60 : null
        );
      insert.run(BASE + 60, `${witness} topic2 replacement choice`, at(0.2), 'active', null, null);
      for (let id = 46; id <= 50; id++)
        insert.run(BASE + id, `${witness} retired choice`, at(160), 'superseded', null, BASE + 1);
      // The learnings table is not small: a count taken there would leave the stratum empty.
      const learning = db.prepare(
        'INSERT INTO learnings(id,content,created_at,status) VALUES(?,?,?,?)'
      );
      for (let id = 1; id <= 60; id++)
        learning.run(BASE + id, `${witness} lesson ${id}`, at(150), 'active');
      for (let id = 51; id <= 53; id++) {
        const text = `${witness} topic${id - 50} review follows decision #${BASE + id - 50}.`;
        insert.run(BASE + id, text, at(60 - id), 'active', null, null);
      }
      // A unit whose target is a learning: its table is the learnings table, which is not small.
      const lessonReview = `${witness} lesson 7 review follows learning #${BASE + 7}.`;
      insert.run(BASE + 54, lessonReview, at(6), 'active', null, null);
      // Two missions the cut-off of the last test changes: one written after it, and one written
      // before it and started after it.
      const mission = db.prepare(
        'INSERT INTO missions(id,name,status,objective,created_at,started_at) VALUES(?,?,?,?,?,?)'
      );
      const goal = (id: number): string =>
        `${witness} topic${id} work applies decision #${BASE + id}.`;
      mission.run('fixture-m01', 'Later mission', 'In Progress', goal(3), at(0.3), at(0.3));
      mission.run('fixture-m02', 'Earlier mission', 'In Progress', goal(4), at(5), at(0.3));
    }));
  }, 120_000);

  it('counts for a unit the rows a search could have returned when its citing row was written', async () => {
    const measured = await report({ shards: 1 });
    expect(measured.recall.pooled.all.searchR10.candidate.units).toBe(4);
    // The three rows that cite a decision saw 45, 46 and 47 eligible decisions, each under the
    // stratum's 50. Counting the superseded rows as well would give 50, 51 and 52, and no unit in
    // the stratum. The row that cites a learning saw 60 learnings: counted in the decisions table
    // it would be a fourth unit.
    for (const depth of ['searchR10', 'searchR5', 'searchFullR5'])
      expect(measured.guards[depth].smallTables).toEqual({ units: 3, guard: 'unavailable' });
    for (const depth of ['missionR5', 'missionObjectiveR5'])
      expect(measured.guards[depth].smallTables).toEqual({ units: 2, guard: 'unavailable' });
  }, 300_000);

  it('skips extraction over the staged store on a nonzero shard under a cut-off', async () => {
    const source = loadBuild(build.root);
    const extractor = source.moduleAt('tools/rbook/record-link-extractor');
    const extract = jest.spyOn(extractor, 'extractRecordLinkCandidates');
    const cutoff = at(1);
    try {
      const scored = await measureStore({
        store: snapshot.stores[0],
        builds: { baseline: build, candidate: build },
        measuredAt: new Date(now).toISOString(),
        hookSamples: 0,
        cutoff,
        clock: cutoff,
        shard: { index: 1, count: 2 },
      });
      expect(extract).toHaveBeenCalled();
      const examined = extract.mock.calls.flatMap(([fields]) => fields as string[]);
      // This mission's creation time is after the cutoff. Only the full staged-label pass,
      // which is needed for shard zero's answer checks, could hand its fields to the extractor.
      expect(examined.some((field) => field.includes('topic3 work applies'))).toBe(false);
      expect(scored.baseline.answers).toBeNull();
      expect(scored.candidate.answers).toBeNull();
    } finally {
      extract.mockRestore();
    }
  }, 120_000);

  it('reads the answer checks from the store as staged, whatever the cut-off', async () => {
    const staged = await report({ shards: 1 });
    // The replacement of the second decision is after this cut-off, and in the staged store.
    const cut = await report({ shards: 1, cutoff: at(1) });
    expect(cut.recall.pooled.all.searchR10.candidate.units).toBe(4);
    // The cut labels lack the replacement decision and the mission written after the cut-off,
    // and date the other mission from its creation.
    expect(cut.v2.labels.citingRows).toBe(staged.v2.labels.citingRows - 2);
    expect(staged.recall.pooled.all.missionR5.candidate.units).toBe(2);
    expect(cut.recall.pooled.all.missionR5.candidate.units).toBe(1);
    // The answer checks are given the staged corpus and its labels: both missions, as they are.
    expect(cut.answers).toEqual(staged.answers);
    expect(staged.answers.pooled.populations.mission.candidate.units).toBe(2);
    // Six decisions were superseded, each with its successor in the store.
    expect(staged.answers.pooled.populations.supersession.candidate.units).toBe(6);
    expect(staged.answers.pooled.integrity.candidate.missingPointers).toBe(0);
  }, 300_000);
});
