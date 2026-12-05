// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The recall report's v2 figures: cells with their own unit counts, old bands with their
// ABOUTME: power, the close-clock replay, the store guards and the summary line a close quotes.

// Without an import or export, TypeScript would put this file's names in one scope with every
// other such test file, and whichever compiled second would fail.
export {};

const {
  PLANNING_SPREAD,
  cellsReport,
  detectable,
  guardsReport,
  summaryLine,
} = require('../../scripts/recall-quality-cells-report');

type Flags = boolean[] | null;
interface Unit {
  id: string;
  eligibleRows?: number;
  sentence: boolean;
  labelled: number;
  ageDays: number[];
  superseded: boolean[];
  replayAgeDays: number[];
  replaySuperseded: boolean[];
  cells: Record<string, Flags>;
  replay: Record<string, Flags>;
}

/** A unit of `ages.length` positives, found or not in every cell alike unless `cells` says more. */
function unit(
  id: string,
  ages: number[],
  found: boolean,
  options: Partial<Unit> & { replayFound?: boolean } = {}
): Unit {
  const sentence = options.sentence ?? true;
  const all = (value: boolean): boolean[] => ages.map(() => value);
  const text = (value: boolean): Flags => (sentence ? all(value) : null);
  return {
    id,
    sentence,
    labelled: ages.length,
    ageDays: ages,
    superseded: all(false),
    // Every positive is a year older at the close clock in these fixtures.
    replayAgeDays: ages.map((age) => age + 365),
    replaySuperseded: all(false),
    cells: {
      fullTop10: all(found),
      fullTop5: all(found),
      sentenceTop10: text(found),
      sentenceTop5: text(found),
      maskedSentenceTop5: text(found),
    },
    replay: {
      fullTop10: all(options.replayFound ?? found),
      maskedSentenceTop5: text(options.replayFound ?? found),
    },
    ...options,
  };
}

const counts = { rows: 0, positives: 0, sources: { v1: { rows: 1, positives: 2 } } };
const caveats = {
  citedWithPositive: 1,
  bareLinksToCitingRows: 2,
  sharingAnId: 1,
  supersedesOnlyPositives: 3,
};
function store(
  projectId: string,
  baseline: Unit[],
  candidate: Unit[] = baseline,
  rows = baseline.length
) {
  const side = (cells: Unit[]) => ({ cells });
  return {
    projectId,
    v2: {
      rule: 'v2: fixture',
      counts: { ...counts, rows },
      replayCaveats: caveats,
    },
    baseline: side(baseline),
    candidate: side(candidate),
  };
}
const clock = new Date().toISOString();

it('gives each cell its own unit count: a unit known only from links has no citing sentence', () => {
  const report = cellsReport(
    [store('a', [unit('text', [0.5], true), unit('links-only', [0.5], true, { sentence: false })])],
    clock
  );
  expect(report.cells.fullTop10.candidate.units).toBe(2);
  expect(report.cells.fullTop5.candidate.units).toBe(2);
  for (const cell of ['sentenceTop10', 'sentenceTop5', 'maskedSentenceTop5'])
    expect(report.cells[cell].candidate.units).toBe(1);
  expect(report.labels).toMatchObject({ citingRows: 2, units: 2, positives: 2 });
  expect(report.labelRule).toBe('v2: fixture');
  // One citing row that cites a decision and a learning is one row and two units.
  const twoTypes = [unit('row-decisions', [0.5], true), unit('row-learnings', [0.5], true)];
  expect(cellsReport([store('a', twoTypes, twoTypes, 1)], clock).labels).toMatchObject({
    citingRows: 1,
    units: 2,
  });
});

it('leaves a positive superseded at the scoring clock out of the denominator, and counts it', () => {
  // Default search drops superseded rows, so no setting could have found them.
  const mixed = unit('mixed', [0.5, 0.5], true, { superseded: [false, true] });
  mixed.cells.fullTop10 = [true, false];
  const gone = unit('gone', [0.5], false, { superseded: [true] });
  const report = cellsReport([store('a', [mixed, gone])], clock);
  expect(report.cells.fullTop10.candidate).toMatchObject({ units: 1, positives: 1, hits: 1 });
  expect(report.labels).toMatchObject({ positives: 3, supersededAtCitingTime: 2 });
  // The same holds in an old band and in a store's own levels: one current positive, found.
  const old = unit('old', [45, 45], true, { superseded: [false, true] });
  old.cells.fullTop10 = [true, false];
  const banded = cellsReport([store('a', [old])], clock);
  expect(banded.oldBands['30To90Days'].fullTop10.candidate).toMatchObject({
    units: 1,
    positives: 1,
    mean: 1,
  });
  expect(banded.projects[0].cells.fullTop10.candidate).toEqual({ units: 1, mean: 1 });
  expect(banded.projects[0].oldBands['30To90Days'].fullTop10.candidate).toEqual({
    units: 1,
    mean: 1,
  });
});

it('puts a positive in a band by whole days: 30 to 90, and from 91 on', () => {
  const ages = [29.99, 30, 90.99, 91, 400];
  const report = cellsReport(
    [
      store(
        'a',
        ages.map((age, index) => unit(`unit-${index}`, [age], true))
      ),
    ],
    clock
  );
  expect(report.oldBands['30To90Days'].fullTop10.candidate.units).toBe(2);
  expect(report.oldBands.over90Days.fullTop10.candidate.units).toBe(2);
  // The replay bands use the same edges on the age at the close clock, a year more here.
  expect(report.replay.byAge['30To90Days'].fullTop10.candidate).toBeNull();
  expect(report.replay.byAge.over90Days.fullTop10.candidate.units).toBe(5);
});

it('says a build paired with itself changed nothing, and what its bands could have detected', () => {
  // Sixteen units cited 30 to 90 days after their positive; nine cited over 90 days after.
  const units = [
    ...Array.from({ length: 16 }, (_, index) => unit(`mid-${index}`, [45], index % 2 === 0)),
    ...Array.from({ length: 9 }, (_, index) => unit(`old-${index}`, [200], false)),
    unit('young', [0.5], true),
  ];
  const report = cellsReport([store('a', units)], clock);
  const mid = report.oldBands['30To90Days'].fullTop10;
  expect(mid.paired).toMatchObject({ units: 16, mean: 0, low: 0, high: 0 });
  // An unchanged release has an observed spread of 0, so the planning spread decides.
  expect(mid.power).toMatchObject({
    units: 16,
    changedUnits: 0,
    observedSpread: 0,
    spreadUsed: PLANNING_SPREAD['30To90Days'],
  });
  expect(mid.power.detectableChange).toBeCloseTo((2.8 * 0.373) / 4, 10);
  // 26.11 points, stated rounded up so that the words never promise more than the band has.
  expect(mid.power.statement).toBe(
    'no paired change observed; cannot detect a 10-point change: the smallest it can detect is 26.2 points'
  );
  const old = report.oldBands.over90Days.maskedSentenceTop5;
  expect(old.power.detectableChange).toBeCloseTo((2.8 * 0.31) / 3, 10);
  expect(old.candidate).toMatchObject({ units: 9, mean: 0 });
});

it('uses the observed spread when it is the larger, and says when ten points are in reach', () => {
  expect(detectable('30To90Days', [])).toEqual({ units: 0, statement: 'no unit in this band' });
  // Two hundred units with the planning spread: 2.8 x 0.373 / sqrt(200) is 7.4 points.
  const calm = detectable('30To90Days', [0.5, ...Array<number>(199).fill(0)]);
  expect(calm.spreadUsed).toBe(0.373);
  expect(calm.statement).toBe('can detect a change of 7.4 points');
  const wild = detectable(
    'over90Days',
    Array.from({ length: 40 }, (_, index) => (index % 2 ? 1 : -1))
  );
  expect(wild.observedSpread).toBeGreaterThan(1);
  expect(wild.spreadUsed).toBe(wild.observedSpread);
  expect(wild.changedUnits).toBe(40);
  // The line is drawn at ten points. 13.5 points is out of reach, and so is 10.05: the figure is
  // rounded up, so the words never read "cannot detect ten: the smallest is 10.0".
  const zeros = (count: number): number[] => Array<number>(count).fill(0);
  expect(detectable('30To90Days', zeros(60)).statement).toBe(
    'no paired change observed; cannot detect a 10-point change: the smallest it can detect is 13.5 points'
  );
  expect(detectable('30To90Days', zeros(108)).statement).toBe(
    'no paired change observed; cannot detect a 10-point change: the smallest it can detect is 10.1 points'
  );
  expect(detectable('30To90Days', zeros(110)).statement).toBe(
    'no paired change observed; can detect a change of 10.0 points'
  );
});

it('scores the replay by age at the close clock and never merges it with the citing-time bands', () => {
  // Cited the same day, so no citing-time old band holds it; forty days old at the close clock.
  const fresh = unit('fresh', [0.5], true, { replayAgeDays: [40], replayFound: false });
  // Superseded by the close clock: the replay leaves it out and counts it.
  const replaced = unit('replaced', [0.5], true, { replayAgeDays: [40], replaySuperseded: [true] });
  const report = cellsReport([store('a', [fresh, replaced])], clock);
  expect(report.oldBands['30To90Days'].fullTop10.candidate).toBeNull();
  const replay = report.replay;
  expect(replay.clock).toBe(clock);
  expect(replay.supersededAtCloseClock).toBe(1);
  expect(replay.byAge['30To90Days'].fullTop10.candidate).toMatchObject({ units: 1, hits: 0 });
  expect(replay.byAge.over90Days.fullTop10.candidate).toBeNull();
  // The same unit on the release build: found when cited, not found at the close clock.
  expect(replay.withinUnit.fullTop10).toMatchObject({
    atCitingTime: { units: 1, mean: 1 },
    atCloseClock: { units: 1, mean: 0 },
    change: { mean: -1 },
  });
  expect(replay.comparability).toMatch(/not comparable across closes/);
  expect(replay.caveats).toEqual(caveats);
  // It is the release build's change. A baseline that went the other way, from not found when
  // cited to found at the close clock, leaves it as it is at both clocks.
  const opposite = unit('fresh', [0.5], false, { replayAgeDays: [40], replayFound: true });
  const released = cellsReport([store('a', [opposite], [fresh])], clock).replay.withinUnit
    .fullTop10;
  expect(released).toMatchObject({
    atCitingTime: { mean: 1 },
    atCloseClock: { mean: 0 },
    change: { mean: -1 },
  });
});

it('adds the stores’ label sources and replay caveats', () => {
  const report = cellsReport(
    [store('a', [unit('one', [0.5], true)]), store('b', [unit('one', [0.5], true)])],
    clock
  );
  expect(report.labels.sources).toEqual({ v1: { rows: 2, positives: 4 } });
  expect(report.replay.caveats).toEqual({
    citedWithPositive: 2,
    bareLinksToCitingRows: 4,
    sharingAnId: 2,
    supersedesOnlyPositives: 6,
  });
});

it('keeps each store’s own level in every cell and old band, which the trend across closes reads', () => {
  const report = cellsReport(
    [
      store('a', [unit('same', [45], false)], [unit('same', [45], true)]),
      store('b', [unit('one', [0.5], true), unit('two', [200], false, { sentence: false })]),
    ],
    clock
  );
  expect(report.projects.map(({ projectId }: { projectId: string }) => projectId)).toEqual([
    'a',
    'b',
  ]);
  const [a, b] = report.projects;
  expect(a.cells.maskedSentenceTop5).toEqual({
    baseline: { units: 1, mean: 0 },
    candidate: { units: 1, mean: 1 },
  });
  expect(a.oldBands['30To90Days'].fullTop10.candidate).toEqual({ units: 1, mean: 1 });
  // Store b: two units on the full text, of which one has a citing sentence.
  expect(b.cells.fullTop10.candidate).toEqual({ units: 2, mean: 0.5 });
  expect(b.cells.sentenceTop5.candidate).toEqual({ units: 1, mean: 1 });
  // An empty denominator is null, as it is in the pooled figures.
  expect(b.oldBands['30To90Days'].fullTop10).toEqual({ baseline: null, candidate: null });
  expect(b.oldBands.over90Days.fullTop10.candidate).toEqual({ units: 1, mean: 0 });
  expect(b.oldBands.over90Days.maskedSentenceTop5.candidate).toBeNull();
});

describe('the store guards and the line a close quotes', () => {
  /** A store's v1 units: +1 is a unit only the release finds, -1 one only the baseline finds. */
  const v1 = (top10: number[], top5: number[] = top10.map(() => 0), eligibleRows = 500) => {
    const side = (change: number[], found: (delta: number) => number) =>
      change.map((delta, index) => ({
        id: `unit-${index}`,
        positives: 1,
        hits: found(delta),
        score: found(delta),
        eligibleRows,
      }));
    const recall = (found: (delta: number) => number) => ({
      searchR10: side(top10, found),
      searchR5: side(top5, found),
      searchFullR5: side([], found),
      missionR5: side([], found),
    });
    return {
      baseline: { recall: recall((delta) => Number(delta <= 0)), cells: [] as Unit[] },
      candidate: { recall: recall((delta) => Number(delta >= 0)), cells: [] as Unit[] },
    };
  };
  const repeat = (count: number, value: number): number[] => Array<number>(count).fill(value);
  const pooled = (mean: number, units: number) => ({
    baseline: { mean: mean - 0.01, units },
    candidate: { mean, units },
  });

  it('names the store that lost, at the depth it lost, and puts it first in the summary', () => {
    const stores = [
      v1([...repeat(60, 1), ...repeat(60, 0)]),
      v1([...repeat(30, -1), ...repeat(90, 0)]),
    ];
    const guards = guardsReport(stores, ['Gains', 'Loses']);
    expect(guards.searchR10.failed).toEqual(['store Loses']);
    expect(guards.searchR5.failed).toEqual([]);
    expect(guards.failed).toEqual(['searchR10: store Loses']);
    const line = summaryLine({
      guards,
      recall: { pooled: { all: { searchR10: pooled(0.8, 240) } } },
      v2: { cells: { maskedSentenceTop5: pooled(0.68, 300) } },
    });
    expect(line).toBe(
      'Guards failed: searchR10: store Loses. Search recall at top ten on the full citing text (v1 labels): 0.7900 to 0.8000 over 240 units. Real-use cell, the citing sentence without its ids at top five (v2 labels): 0.6700 to 0.6800 over 300 units.'
    );
  });

  it('names every failure: a store at top five only, and each stratum by itself', () => {
    const stores = [
      // 120 units that gain at top ten and lose 30 at top five.
      v1([...repeat(60, 1), ...repeat(60, 0)], [...repeat(30, -1), ...repeat(90, 0)]),
      // 24 units whose target tables held 30 rows: a small store and a small table at once.
      v1([...repeat(12, -1), ...repeat(12, 0)], repeat(24, 0), 30),
    ];
    const guards = guardsReport(stores, ['Deep', 'Tiny']);
    expect(guards.searchR10.failed).toEqual([
      'store Tiny',
      'stores under 100 units',
      'tables under 50 eligible rows',
    ]);
    expect(guards.searchR5.failed).toEqual(['store Deep']);
    expect(guards.searchR10.smallTables).toMatchObject({ units: 24, guard: 'fail' });
    expect(guards.failed).toEqual([
      'searchR10: store Tiny',
      'searchR10: stores under 100 units',
      'searchR10: tables under 50 eligible rows',
      'searchR5: store Deep',
    ]);
    // Two stores, the stratum of small stores and the stratum of small tables, at each depth.
    expect(guards.guarded).toBe(8);
    const line = summaryLine({
      guards,
      recall: { pooled: { all: { searchR10: pooled(0.8, 144) } } },
      v2: { cells: { maskedSentenceTop5: pooled(0.68, 300) } },
    });
    expect(line).toMatch(
      /^Guards failed: searchR10: store Tiny; searchR10: stores under 100 units; searchR10: tables under 50 eligible rows; searchR5: store Deep\. Search recall /
    );
  });

  it('says so when no guard failed, and when a figure is unavailable', () => {
    const guards = guardsReport([v1(repeat(24, 1))], ['Only']);
    expect(guards.failed).toEqual([]);
    // The store and the stratum of small stores, at each depth. No unit is in a small table.
    expect(guards.guarded).toBe(4);
    const line = summaryLine({
      guards,
      recall: { pooled: { all: { searchR10: { baseline: null, candidate: null } } } },
      v2: { cells: { maskedSentenceTop5: pooled(0.5, 10) } },
    });
    expect(line).toMatch(/^No store or stratum guard failed\. /);
    expect(line).toContain('(v1 labels): unavailable.');
  });

  it('guards each added surface with its own units and reports a stratum below threshold', () => {
    const search = v1(repeat(0, 0), repeat(0, 0), 45);
    const full = v1(repeat(20, -1), repeat(0, 0), 100);
    const mission = v1(repeat(20, 0), repeat(0, 0), 45);
    for (const side of ['baseline', 'candidate'] as const) {
      search[side].recall.searchFullR5 = full[side].recall.searchR10;
      search[side].recall.missionR5 = mission[side].recall.searchR10;
      search[side].cells = Array.from({ length: 25 }, (_, index) => {
        const scored = unit(`mission-${index}`, [45], true, {
          eligibleRows: index < 15 ? 45 : 55,
          superseded: [index === 24],
        });
        scored.cells.missionObjectiveR5 = [side === 'baseline'];
        return scored;
      });
      // A regular v2 search unit has no mission score and cannot change this denominator.
      search[side].cells.push(unit('decision-search', [45], true));
    }
    const guards = guardsReport([{ ...search, projectId: 'one' }], ['One']);
    expect(guards.searchFullR5.stores).toMatchObject([{ units: 20, guard: 'fail' }]);
    expect(guards.missionR5.stores).toMatchObject([{ units: 20, guard: 'pass' }]);
    expect(guards.missionR5.smallTables).toMatchObject({ units: 20, guard: 'pass' });
    expect(guards.missionObjectiveR5).toMatchObject({
      stores: [{ units: 24, guard: 'fail' }],
      smallStores: { units: 24, guard: 'fail' },
      smallTables: { units: 15, guard: 'unavailable' },
      notGuarded: ['tables under 50 eligible rows'],
    });
    expect(guards.failed).toContain('missionObjectiveR5: store One');
    expect(guards.guarded).toBe(7);

    const report = cellsReport(
      [store('one', search.baseline.cells, search.candidate.cells)],
      clock
    );
    expect(report.cells.missionObjectiveR5).toMatchObject({
      baseline: { units: 24, hits: 24 },
      candidate: { units: 24, hits: 0 },
    });
    expect(report.replay.withinUnit).not.toHaveProperty('missionObjectiveR5');
  });

  it('does not report a pass when nothing was large enough to guard', () => {
    const guards = guardsReport([v1(repeat(10, 1))], ['Few']);
    expect(guards.searchR10.stores).toEqual([{ name: 'Few', units: 10, guard: 'none' }]);
    expect(guards).toMatchObject({ failed: [], guarded: 0 });
    const line = summaryLine({
      guards,
      recall: { pooled: { all: { searchR10: pooled(0.8, 10) } } },
      v2: { cells: { maskedSentenceTop5: pooled(0.5, 10) } },
    });
    expect(line).toMatch(/^No store or stratum had enough units to be guarded\. /);
  });
});
