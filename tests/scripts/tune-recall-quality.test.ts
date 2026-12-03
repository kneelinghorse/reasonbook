// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks that the tuning tool takes the first listed setting that passes, never the best scorer.
// ABOUTME: Exercises stage 1's checks and keeps row-level evidence out of the public receipt.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const {
  checkRun,
  evaluateCandidates,
  readCandidates,
} = require('../../scripts/tune-recall-quality');
const {
  captureSnapshot,
  readSnapshot,
  rowHashes,
} = require('../../scripts/tune-recall-quality-snapshot');
const { sha } = require('../../scripts/retrieval-quality-fixture');

const surfaces = ['searchR10', 'searchR5', 'missionR5', 'firstPromptR5', 'laterPromptR3'];
const privateRow = 'PRIVATE_CITING_ROW';
const setting = (poolMultiplier: number, citationRankCap: number) => ({
  keywordCap: 64,
  keywordSelection: 'rarest',
  poolMultiplier,
  citationRankCap,
});
const listed = [setting(10, 10), setting(5, 10), setting(10, 32)];
// The sealed bootstrap is slow inside jest's sandbox, so cohorts stay as small as each check
// allows: 24 units is enough for a store's own guard (20), and 100 keeps it out of the stratum.
const SMALL = 24;
const LARGE = 100;

const missClasses = (counts: Record<string, number> = {}) => ({
  supersededAtCutoff: 0,
  noKeywordOverlap: 0,
  outsideKeywordCap: 0,
  outsideCandidatePool: 0,
  bm25TopTenDisplaced: 0,
  inPoolBelowTen: 0,
  citationNeighborBelowTen: 0,
  missingSliceTarget: 0,
  ...counts,
});

function unit(id: number, hit: boolean) {
  const score = {
    id: `${privateRow}-${id}`,
    positives: 1,
    hits: Number(hit),
    score: Number(hit),
    found: [hit],
  };
  const ageBand = ['under1Day', '1To29Days', '30To90Days', 'over90Days'][id % 4];
  return { ...score, half: id % 2 ? 'test' : 'tune', eligibleRows: 500, age: { [ageBand]: score } };
}

type Hit = (surface: string, id: number) => boolean;
type Arm = ReturnType<typeof arm>;
/** `hit(surface, id)` says whether that unit's one positive was found. */
function arm(hit: Hit, options: { searchMs?: number; units?: number; candidate?: boolean } = {}) {
  const ids = Array.from({ length: options.units ?? SMALL }, (_, id) => id);
  const recall = Object.fromEntries(
    surfaces.map((surface) => [surface, ids.map((id) => unit(id, hit(surface, id)))])
  );
  const misses = recall.searchR10.reduce((sum, { positives, hits }) => sum + positives - hits, 0);
  return {
    recall,
    queryTimes: { searchR10: ids.map(() => options.searchMs ?? 1) },
    ...(options.candidate !== false && {
      missClasses: missClasses({ outsideCandidatePool: misses }),
    }),
  };
}

const noneRemoved = { search: 0, mission: 0, hooks: 0 };
const labelsOf = (run: Arm) => ({
  units: {
    search: run.recall.searchR10.length,
    mission: run.recall.missionR5.length,
    hooks: run.recall.firstPromptR5.length,
  },
  removedUnits: noneRemoved,
});
const labels = {
  units: { search: SMALL, mission: SMALL, hooks: SMALL },
  removedUnits: noneRemoved,
};
const receipt = (baselines: Arm[], candidates: Arm[], projectId = 'fixture-a') => ({
  projectId,
  labels: labelsOf(candidates[0] ?? baselines[0] ?? arm(() => false)),
  baselines,
  candidates,
});
const none: Hit = () => false;
const baseline = (hit: Hit = none, options = {}): Arm => arm(hit, { ...options, candidate: false });
// A candidate that finds a third of the search units the baseline missed, and changes nothing else.
const gains: Hit = (surface, id) => surface === 'searchR10' && id % 3 === 0;
const everything: Hit = (surface) => surface === 'searchR10';
const names = (stores: unknown[]): string[] => stores.map((_, index) => `Store ${index + 1}`);
const options = (stores: unknown[], extra = {}) => ({
  names: names(stores),
  baselines: ['release'],
  configurations: [listed[0]],
  ...extra,
});

it('scores every listed setting against each named build and takes the first that passes', () => {
  // The first setting gains nothing; the second gains; the third finds everything.
  const settings = (): Arm[] => [arm(none), arm(gains), arm(everything)];
  const stores = [
    receipt([baseline(), baseline()], settings()),
    receipt([baseline(), baseline()], settings(), 'fixture-b'),
  ];
  const report = evaluateCandidates(
    stores,
    options(stores, { baselines: ['release', 'earlier'], configurations: listed })
  );
  expect(report.reference).toBe('release');
  expect(
    report.candidates.map(({ configuration }: { configuration: unknown }) => configuration)
  ).toEqual(listed);
  expect(report.candidates.map((candidate: any) => candidate.stageOne.result)).toEqual([
    'fail',
    'pass',
    'pass',
  ]);
  // Order decides: the third setting scores higher and is still not the one taken.
  const [, second, third] = report.candidates;
  expect(third.against.release.recall.searchR10.candidate.mean).toBeGreaterThan(
    second.against.release.recall.searchR10.candidate.mean
  );
  expect(report.firstPassing).toBe(1);
  expect(Object.keys(second.against)).toEqual(['release', 'earlier']);
  expect(second.against.release.recall.searchR10).toMatchObject({
    baseline: { mean: 0, units: 2 * SMALL },
    candidate: { units: 2 * SMALL, hits: 16 },
  });
  expect(second.against.release.searchR10Hits).toMatchObject({
    rescuedByCandidate: 16,
    lostByCandidate: 0,
    missedByBoth: 32,
    positives: 2 * SMALL,
  });
  expect(second.against.release.hooks.firstPromptR5).toEqual({
    units: 2 * SMALL,
    baselineHits: 0,
    candidateHits: 0,
    unchanged: 'pass',
  });
  expect(report.stores).toEqual([
    { name: 'Store 1', projectId: 'fixture-a', apart: false, ...labels },
    { name: 'Store 2', projectId: 'fixture-b', apart: false, ...labels },
  ]);
  expect(JSON.stringify(report)).not.toMatch(new RegExp(privateRow + '|positiveIds|"found":'));
});

it('reports no setting when none passes', () => {
  const stores = [receipt([baseline()], [arm(none)])];
  const report = evaluateCandidates(stores, options(stores));
  expect(report.firstPassing).toBeNull();
  expect(report.candidates[0].stageOne.failed).toEqual([
    'search recall at top ten is not above the reference',
  ]);
});

it('reads the pooled checks against the reference alone and the guards against every build', () => {
  // Against the earlier build the setting gains nothing overall and one store loses. The pooled
  // checks do not look there; the guards do, and they block.
  const earlier = (lost: boolean): Arm =>
    baseline((surface, id) => surface === 'searchR10' && (lost ? id % 3 !== 1 : id % 3 === 0));
  const stores = [
    receipt([baseline(), earlier(false)], [arm(gains)]),
    receipt([baseline(), earlier(true)], [arm(gains)], 'fixture-b'),
  ];
  const report = evaluateCandidates(stores, options(stores, { baselines: ['release', 'earlier'] }));
  const [candidate] = report.candidates;
  expect(candidate.against.release.guards.searchR10.failed).toEqual([]);
  expect(candidate.against.earlier.recall.searchR10.paired.high).toBeLessThan(0);
  expect(candidate.stageOne).toMatchObject({
    result: 'fail',
    failed: [
      'searchR10 guard against earlier: store Store 2',
      'searchR10 guard against earlier: stores under 100 units',
    ],
  });
  expect(report.firstPassing).toBeNull();
});

it('lets an unguarded stratum through and says it was not guarded', () => {
  // Nineteen units in the only small store, all worse; the large store carries the pooled gain.
  const small = (found: boolean): Arm =>
    arm((surface) => surface === 'searchR10' && found, { units: 19, candidate: !found });
  const stores = [
    receipt([baseline(none, { units: LARGE })], [arm(gains, { units: LARGE })]),
    receipt([small(true)], [small(false)], 'fixture-small'),
  ];
  const [candidate] = evaluateCandidates(stores, options(stores)).candidates;
  expect(candidate.against.release.guards.searchR10.smallStores).toEqual({
    stores: 1,
    units: 19,
    guard: 'unavailable',
  });
  expect(candidate.stageOne.result).toBe('pass');
  expect(candidate.stageOne.unavailable).toEqual(
    expect.arrayContaining(['searchR10 guard against release: stores under 100 units'])
  );
});

it('keeps a lost surface, a missing one, a changed hook and a slow search explicit', () => {
  const before = baseline((surface) => surface === 'missionR5' || surface === 'searchR5');
  const after = arm((surface, id) => gains(surface, id) || surface === 'firstPromptR5', {
    searchMs: 1.201,
  });
  // No unit is older than 90 days in this cohort.
  for (const run of [before, after])
    for (const row of run.recall.searchR10)
      if (row.age.over90Days) row.age = { under1Day: row.age.over90Days };
  const stores = [receipt([before], [after])];
  expect(evaluateCandidates(stores, options(stores)).candidates[0].stageOne).toEqual({
    result: 'fail',
    failed: [
      'searchR5 guard against release: store Store 1',
      'searchR5 guard against release: stores under 100 units',
      'search recall at top five is below the reference',
      'mission recall at top five is below the reference',
      'search p95 is over 1.2 times the reference',
      'firstPromptR5 per-unit recall changed',
    ],
    unavailable: [
      'searchR10 guard against release: tables under 50 eligible rows',
      'searchR5 guard against release: tables under 50 eligible rows',
      'search recall at top ten, over90Days',
    ],
  });
});

it.each([false, true])(
  'reconciles the miss classes with the misses (corrupted=%s)',
  (corrupted) => {
    const candidate = arm(gains);
    candidate.missClasses = missClasses({
      supersededAtCutoff: 6,
      outsideKeywordCap: corrupted ? 11 : 10,
    });
    const stores = [receipt([baseline()], [candidate])];
    const evaluate = (): any => evaluateCandidates(stores, options(stores));
    if (corrupted) expect(evaluate).toThrow(/Miss classes do not reconcile/);
    else
      expect(evaluate().candidates[0].missClasses).toEqual(
        missClasses({ supersededAtCutoff: 6, outsideKeywordCap: 10 })
      );
  }
);

it('reports a store listed apart by itself and leaves it out of every pooled figure', () => {
  const stores = [
    receipt([baseline()], [arm(gains)]),
    receipt([baseline(everything)], [arm(none)], 'replayed-before'),
  ];
  const run = (apart: string[]): any => evaluateCandidates(stores, options(stores, { apart }));
  const pooled = run([]).candidates[0].against.release.recall.searchR10;
  expect(pooled.paired.units).toBe(2 * SMALL);
  expect(pooled.paired.mean).toBeLessThan(0);

  const report = run(['replayed-before']);
  const deciding = report.candidates[0].against.release.recall.searchR10;
  expect(deciding.paired).toMatchObject({ units: SMALL });
  expect(deciding.paired.low).toBeGreaterThan(0);
  expect(report.apart[0].against.release.recall.searchR10.paired).toMatchObject({
    units: SMALL,
    mean: -1,
  });
  expect(report.apart[0].stageOne).toBeUndefined();
  // Its misses stay with it too: 16 of the pooled store's 24 units, 24 of its own.
  expect(report.candidates[0].missClasses.outsideCandidatePool).toBe(16);
  expect(report.apart[0].missClasses.outsideCandidatePool).toBe(SMALL);
  // Setting a store apart takes it out of every guard, so each verdict says so.
  expect(report.candidates[0].stageOne.unavailable).toContain(
    'store Store 2: listed apart, outside every guard and pooled figure'
  );
  expect(report.stores.map(({ apart }: { apart: boolean }) => apart)).toEqual([false, true]);
  expect(() => run(['not-in-the-snapshot'])).toThrow(/listed apart is not in the snapshot/);
  expect(() => run(['fixture-a', 'replayed-before'])).toThrow(/Every store is listed apart/);
});

it('checks what a run names before anything is scored, and gives each store its own name', () => {
  // On the once-only run a typo found after scoring would spend the one look at the cohort.
  const stores = [
    { projectId: 'a', name: 'Same name' },
    { projectId: 'b', name: 'Same name' },
    { projectId: 'c', name: 'Its own' },
  ];
  const check = (extra: object): string[] =>
    checkRun({ stores, baselines: ['release', 'earlier'], apart: [], ...extra });
  expect(check({})).toEqual(['Same name (a)', 'Same name (b)', 'Its own']);
  expect(() => check({ apart: ['no-such-store'] })).toThrow(/listed apart is not in the snapshot/);
  expect(() => check({ apart: ['a', 'a'] })).toThrow(/listed twice/);
  expect(() => check({ apart: ['a', 'b', 'c'] })).toThrow(/Every store is listed apart/);
  expect(() => check({ baselines: ['release', 'release'] })).toThrow(/share a name/);
  // A display name can be the very text another store's name is given to tell it apart.
  const colliding = [...stores.slice(0, 2), { projectId: 'c', name: 'Same name (a)' }];
  expect(() => checkRun({ stores: colliding, baselines: ['release'], apart: [] })).toThrow(
    /reported under one name/
  );
});

it('checks the scored units of every kind and every store against the label counts', () => {
  // Three different counts, so a check of one kind cannot pass for another.
  const shaped = (): Arm => {
    const run = arm(gains);
    run.recall.missionR5 = run.recall.missionR5.slice(0, 5);
    for (const hook of ['firstPromptR5', 'laterPromptR3'])
      run.recall[hook] = run.recall[hook].slice(0, 9);
    return run;
  };
  const build = () => {
    const before = [shaped()];
    delete (before[0] as Partial<Arm>).missClasses;
    return receipt(before, [shaped()]);
  };
  const stores = () => [build(), { ...build(), projectId: 'fixture-b' }];
  const run = (given: ReturnType<typeof stores>): unknown =>
    evaluateCandidates(given, options(given));
  expect(stores()[0].labels.units).toEqual({ search: SMALL, mission: 5, hooks: 9 });
  expect(() => run(stores())).not.toThrow();
  const missing = (surface: string, store: number) => {
    const given = stores();
    for (const side of [...given[store].baselines, ...given[store].candidates])
      side.recall[surface].pop();
    return given;
  };
  // The second store too, a mission unit, and a unit of each hook: each is seen by itself.
  for (const surface of ['missionR5', 'firstPromptR5', 'laterPromptR3'])
    expect(() => run(missing(surface, 1))).toThrow(/label counts/);
  expect(() => run(missing('missionR5', 0))).toThrow(/label counts/);
});

it('fails an empty top-ten measurement, and an age band that is wholly below the reference', () => {
  const emptied = (run: Arm): Arm => {
    for (const surface of ['searchR10', 'searchR5']) run.recall[surface] = [];
    run.queryTimes.searchR10 = [];
    if (run.missClasses) run.missClasses = missClasses();
    return run;
  };
  const empty = [receipt([emptied(baseline())], [emptied(arm(none))])];
  const none10 = evaluateCandidates(empty, options(empty)).candidates[0].stageOne;
  expect(none10.result).toBe('fail');
  expect(none10.failed).toContain('search recall at top ten is not above the reference');
  expect(none10.unavailable).toContain('search recall at top ten');

  // The gain is in three age bands; every unit over 90 days old was found before and is lost.
  const old = (id: number): boolean => id % 4 === 3;
  const before = baseline((surface, id) => surface === 'searchR10' && old(id));
  const after = arm((surface, id) => surface === 'searchR10' && !old(id));
  const banded = [receipt([before], [after])];
  const verdict = evaluateCandidates(banded, options(banded)).candidates[0];
  expect(verdict.against.release.recall.searchR10.paired.low).toBeGreaterThan(0);
  expect(verdict.stageOne.failed).toEqual([
    'search recall at top ten, over90Days is below the reference',
  ]);
});

it('passes a search p95 of exactly 1.2 times the reference, and fails the next step up', () => {
  const timed = (searchMs: number) => {
    const stores = [receipt([baseline(none, { searchMs: 5 })], [arm(gains, { searchMs })])];
    return evaluateCandidates(stores, options(stores)).candidates[0];
  };
  expect(timed(6).against.release.searchTiming.ratio).toBe(1.2);
  expect(timed(6).stageOne.result).toBe('pass');
  expect(timed(6.01).stageOne.failed).toEqual(['search p95 is over 1.2 times the reference']);
});

it('needs the pooled gain to be beyond chance, and a loss to be beyond chance before it blocks', () => {
  // One unit of 24 gained at top ten: a positive mean whose interval reaches 0 is not a gain.
  const oneGained: Hit = (surface, id) => surface === 'searchR10' && id === 0;
  const weak = [receipt([baseline()], [arm(oneGained)])];
  const weakVerdict = evaluateCandidates(weak, options(weak)).candidates[0];
  expect(weakVerdict.against.release.recall.searchR10.paired).toMatchObject({ low: 0 });
  expect(weakVerdict.against.release.recall.searchR10.paired.mean).toBeGreaterThan(0);
  expect(weakVerdict.stageOne.failed).toEqual([
    'search recall at top ten is not above the reference',
  ]);

  // One unit of 24 lost at top five and at mission start: a negative mean inside its interval
  // blocks nothing. The hooks are identical, as they are by construction.
  const elsewhere: Hit = (surface) => surface !== 'searchR10';
  const lostOne: Hit = (surface, id) =>
    gains(surface, id) || (elsewhere(surface, id) && (id !== 0 || /Prompt/.test(surface)));
  const slight = [receipt([baseline(elsewhere)], [arm(lostOne)])];
  const slightVerdict = evaluateCandidates(slight, options(slight)).candidates[0];
  for (const surface of ['searchR5', 'missionR5']) {
    const { paired } = slightVerdict.against.release.recall[surface];
    expect(paired.mean).toBeLessThan(0);
    expect(paired.high).toBe(0);
  }
  expect(slightVerdict.stageOne).toMatchObject({ result: 'pass', failed: [] });
});

it('lists an empty hook measurement and an absent p95 as unavailable, and fails neither', () => {
  const empty = (run: Arm): Arm => {
    run.recall.firstPromptR5 = [];
    run.recall.laterPromptR3 = [];
    run.queryTimes.searchR10 = run.queryTimes.searchR10.map(() => 0);
    return run;
  };
  const stores = [receipt([empty(baseline())], [empty(arm(gains))])];
  const verdict = evaluateCandidates(stores, options(stores)).candidates[0];
  expect(verdict.against.release.searchTiming.ratio).toBeNull();
  expect(verdict.stageOne.result).toBe('pass');
  expect(verdict.stageOne.unavailable).toEqual(
    expect.arrayContaining([
      'search p95',
      'firstPromptR5 per-unit recall',
      'laterPromptR3 per-unit recall',
    ])
  );
});

it.each([
  'a different unit in one build',
  'a missing timing sample',
  'a repeated unit',
  'a missing setting',
  'a missing baseline',
  'a repeated store',
  'missing label counts',
  'the same rows missing from every build',
  'a surface no build scored',
])('rejects a worker receipt with %s instead of publishing a verdict', (corruption) => {
  const candidates = [arm(gains)];
  const baselines = [baseline()];
  const stores: any[] = [receipt(baselines, candidates)];
  if (corruption === 'a different unit in one build') candidates[0].recall.searchR10[0].id = 'x';
  if (corruption === 'a missing timing sample') candidates[0].queryTimes.searchR10.pop();
  if (corruption === 'a repeated unit') {
    for (const run of [...baselines, ...candidates])
      run.recall.searchR10[1].id = run.recall.searchR10[0].id;
  }
  if (corruption === 'a missing setting') stores[0].candidates = [];
  if (corruption === 'a missing baseline') stores[0].baselines = [];
  if (corruption === 'a repeated store') stores.push(receipt(baselines, candidates));
  if (corruption === 'missing label counts') delete stores[0].labels;
  // Rows missing alike from every build still pair, so only the label counts can show them.
  if (corruption === 'the same rows missing from every build') {
    for (const run of [...baselines, ...candidates]) {
      run.recall.searchR10.pop();
      run.queryTimes.searchR10.pop();
    }
    candidates[0].missClasses = missClasses({ outsideCandidatePool: 15 });
  }
  if (corruption === 'a surface no build scored')
    for (const run of [...baselines, ...candidates]) run.recall.searchR5 = [];
  expect(() => evaluateCandidates(stores, options(stores))).toThrow(
    /measurement|timing|identities|label counts/i
  );
});

describe('the files the tool reads and writes', () => {
  let scratch: string;
  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-tune-files-test-'));
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const candidatesFile = (value: unknown): string => {
    const file = path.join(scratch, 'candidates.json');
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };

  it('claims its output before any build, and leaves no empty report when the run fails', () => {
    const descriptor = path.join(scratch, 'descriptor.json');
    fs.writeFileSync(
      descriptor,
      JSON.stringify({
        measuredAt: new Date().toISOString(),
        stores: [{ projectId: 'a', name: 'A', corpus: { projectId: 'a' } }],
        skipped: [],
        registered: 1,
      })
    );
    const run = (output: string) =>
      spawnSync(
        process.execPath,
        [
          path.resolve(__dirname, '../../scripts/tune-recall-quality.js'),
          ...['--snapshot', descriptor],
          // No such commit: the first build fails, right after the output is claimed.
          ...['--baseline', 'release=refs/heads/no-such-branch-for-this-test'],
          ...['--candidate', 'HEAD'],
          ...['--candidates', candidatesFile(listed)],
          ...['--output', output],
        ],
        { encoding: 'utf8' }
      );
    const report = path.join(scratch, 'new-folder', 'report.json');
    const failed = run(report);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/^Recall tuning failed: /);
    // The claim made the folder; the failed run took its empty file away again.
    expect(fs.existsSync(path.dirname(report))).toBe(true);
    expect(fs.existsSync(report)).toBe(false);

    // A folder that cannot be written is refused for that reason, although the unknown commit
    // would fail the build too: the claim comes first. Root may write anywhere.
    if (process.getuid?.() === 0) return;
    const locked = path.join(scratch, 'locked');
    fs.mkdirSync(locked, { mode: 0o500 });
    try {
      const refused = run(path.join(locked, 'report.json'));
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(/EACCES/);
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it('keeps the report of a run that finishes', () => {
    const row = (id: number, decision_text: string, minutesAgo: number) => ({
      id,
      decision_text,
      created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      context_text: null,
      alternatives: null,
      consequences: null,
      deciders: null,
      sprint_id: null,
      superseded_by: null,
      project_id: 'a',
      status: 'active',
    });
    const decisions = [
      row(11, 'Set the file backup retention checksum', 60),
      row(12, 'File backup retention follows decision #11.', 1),
    ];
    const corpus = {
      projectId: 'a',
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
    const descriptor = path.join(scratch, 'descriptor.json');
    fs.writeFileSync(
      descriptor,
      JSON.stringify({
        measuredAt: new Date().toISOString(),
        stores: [{ projectId: 'a', name: 'A', corpus }],
        skipped: [],
        registered: 1,
      })
    );
    const report = path.join(scratch, 'new-folder', 'counts.json');
    // A count of the labels needs one build and no scoring: the shortest run that finishes.
    const finished = spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, '../../scripts/tune-recall-quality.js'),
        ...['--snapshot', descriptor],
        ...['--baseline', 'release=HEAD'],
        '--count-only',
        ...['--output', report],
      ],
      { encoding: 'utf8' }
    );
    expect(finished.stderr).toBe('');
    expect(finished.status).toBe(0);
    expect(JSON.parse(finished.stdout)).toMatchObject({ measuredStores: 1, searchUnits: 1 });
    // The file claimed before the build now holds the report: the cleanup of a failed run must
    // not take a finished one away.
    expect(JSON.parse(fs.readFileSync(report, 'utf8')).stores).toEqual([
      expect.objectContaining({ name: 'A', units: expect.objectContaining({ search: 1 }) }),
    ]);
  }, 120_000);

  it('reads the candidate list in its own order', () => {
    expect(readCandidates(candidatesFile(listed))).toEqual(listed);
  });

  it.each([
    ['an empty list', []],
    ['a setting without its pool', [{ ...listed[0], poolMultiplier: undefined }]],
    ['a value outside the retriever’s options', [{ ...listed[0], poolMultiplier: 7 }]],
    ['an extra field', [{ ...listed[0], recencyWeight: 0.2 }]],
    ['the same setting twice', [listed[0], listed[0]]],
  ])('refuses %s', (_name, value) => {
    expect(() => readCandidates(candidatesFile(value))).toThrow(/candidate list/);
  });

  it('refuses to write a snapshot descriptor, which holds record text, inside the checkout', async () => {
    const inside = path.resolve(__dirname, '../../rbook/research/private-descriptor.json');
    await expect(
      captureSnapshot({ file: inside, storeFiles: [], build: { root: scratch }, scratch })
    ).rejects.toThrow(/stays outside this checkout/);
    expect(fs.existsSync(inside)).toBe(false);
  });

  it('refuses a descriptor in a folder of the checkout whose name starts with two dots', async () => {
    const inside = path.resolve(__dirname, '../../..private/descriptor.json');
    await expect(
      captureSnapshot({ file: inside, storeFiles: [], build: { root: scratch }, scratch })
    ).rejects.toThrow(/stays outside this checkout/);
    expect(fs.existsSync(path.dirname(inside))).toBe(false);
  });

  it('writes a descriptor that the tool reads back, with record text and without source paths', async () => {
    // A stand-in for the compiled resolver: the listed-file path needs only the config folder.
    const compat = path.join(scratch, 'build/dist/intelligence');
    fs.mkdirSync(compat, { recursive: true });
    fs.writeFileSync(
      path.join(compat, 'legacy-compat.js'),
      `module.exports = { resolveConfigDirectory: () => ${JSON.stringify(path.join(scratch, 'config'))}, resolveRecordPaths: () => { throw new Error('unused'); } };`
    );
    const Database = require('better-sqlite3');
    const storeFile = path.join(scratch, 'somewhere/private-folder-name/store.sqlite');
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const db = new Database(storeFile);
    db.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO metadata VALUES ('project_id', 'listed-store'), ('project_name', 'Listed Store');
      CREATE TABLE strategic_decisions (id INTEGER PRIMARY KEY, project_id TEXT, created_at TEXT,
        decision_text TEXT, status TEXT, superseded_by INTEGER, sprint_id TEXT, evidence TEXT);
      CREATE TABLE learnings (id INTEGER PRIMARY KEY, project_id TEXT, created_at TEXT,
        content TEXT, status TEXT, sprint_id TEXT);
      CREATE TABLE missions (id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT,
        started_at TEXT, objective TEXT, success_criteria TEXT);
      CREATE TABLE sprints (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, status TEXT);
      CREATE VIRTUAL TABLE decisions_fts USING fts5(decision_text);
      INSERT INTO strategic_decisions (id, project_id, created_at, decision_text, status)
        VALUES (1, 'listed-store', '${new Date().toISOString()}', 'A recorded choice', 'active');
    `);
    db.close();
    const file = path.join(scratch, 'out/descriptor.json');
    const stagingScratch = path.join(scratch, 'staging');
    fs.mkdirSync(stagingScratch);

    const receipt = await captureSnapshot({
      file,
      storeFiles: [storeFile],
      build: { root: path.join(scratch, 'build') },
      scratch: stagingScratch,
    });
    expect(receipt).toMatchObject({ source: 'listed', registered: 1, staged: 1, skipped: 0 });
    expect(fs.statSync(file).mode & 0o077).toBe(0);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('A recorded choice');
    expect(text).not.toContain('private-folder-name');
    const snapshot = readSnapshot(file);
    expect(snapshot.descriptorSha256).toBe(receipt.descriptorSha256);
    expect(snapshot.stores.map(({ projectId, name }: any) => [projectId, name])).toEqual([
      ['listed-store', 'Listed Store'],
    ]);
    // A second capture never replaces the first: every later run reads the same snapshot.
    await expect(
      captureSnapshot({
        file,
        storeFiles: [storeFile],
        build: { root: path.join(scratch, 'build') },
        scratch: stagingScratch,
      })
    ).rejects.toThrow(/already exists/);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    [
      'store counts that do not add up',
      JSON.stringify({
        measuredAt: new Date().toISOString(),
        stores: [{ projectId: 'a', name: 'A', corpus: { projectId: 'a' } }],
        skipped: [],
        registered: 2,
      }),
    ],
    [
      'a store whose corpus is another project’s',
      JSON.stringify({
        measuredAt: new Date().toISOString(),
        stores: [{ projectId: 'a', name: 'A', corpus: { projectId: 'b' } }],
        skipped: [],
        registered: 1,
      }),
    ],
  ])('refuses a descriptor with %s', (_name, content) => {
    const file = path.join(scratch, 'descriptor.json');
    fs.writeFileSync(file, content);
    expect(() => readSnapshot(file)).toThrow(/snapshot descriptor/);
  });

  it('hashes each decision text and learning content of a snapshot once', () => {
    const hashes = rowHashes({
      stores: [
        {
          corpus: {
            decisions: [{ decision_text: 'Shared decision' }, { decision_text: 'Own decision' }],
            learnings: [{ content: 'Shared lesson' }],
          },
        },
        { corpus: { decisions: [{ decision_text: 'Shared decision' }], learnings: [] } },
      ],
    });
    expect(hashes.sort()).toEqual(
      [sha('Shared decision'), sha('Own decision'), sha('Shared lesson')].sort()
    );
  });
});
