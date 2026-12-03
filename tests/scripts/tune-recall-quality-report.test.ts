// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The store and stratum guards catch a loss that a pooled gain hides, on planted cohorts.
// ABOUTME: Pins what they cannot see, so their blind spots stay stated beside their claim.

// Without an import or export, TypeScript would put this file's names in one scope with every
// other such test file, and whichever compiled second would fail.
export {};

const { GUARD_LIMITS, storeGuards } = require('../../scripts/tune-recall-quality-report');

interface Unit {
  id: string;
  positives: number;
  hits: number;
  score: number;
  eligibleRows: number;
}
interface Interval {
  mean: number;
  low: number;
  high: number;
}
interface Guards {
  stores: Array<{ name: string; units: number; guard: string; paired?: Interval }>;
  smallStores: { stores: number; units: number; guard: string; paired?: Interval };
  smallTables: { units: number; guard: string; paired?: Interval };
  failed: string[];
  notGuarded: string[];
}

const BIG_TABLE = 500;

/** One unit per entry of `change`: -1 found before and lost, 0 unchanged, 1 missed before and found. */
function store(name: string, change: number[], eligibleRows: number | number[] = BIG_TABLE) {
  const rows = (index: number): number =>
    Array.isArray(eligibleRows) ? eligibleRows[index] : eligibleRows;
  const side = (found: (delta: number) => number): Unit[] =>
    change.map((delta, index) => ({
      id: `unit-${index}`,
      positives: 1,
      hits: found(delta),
      score: found(delta),
      eligibleRows: rows(index),
    }));
  return {
    name,
    baseline: side((delta) => Number(delta < 0)),
    candidate: side((delta) => Number(delta > 0)),
  };
}

const repeat = (count: number, value: number): number[] => Array<number>(count).fill(value);
const guards = (...stores: ReturnType<typeof store>[]): Guards => storeGuards(stores);

it('states the thresholds the guards were built with', () => {
  // Chosen after seeing sprint 113's data; a change here changes what the scope sentence claims.
  expect(GUARD_LIMITS).toEqual({
    storeUnits: 20,
    smallStoreUnits: 100,
    smallTableRows: 50,
    stratumUnits: 20,
  });
});

it('gives a store of 19 units no guard of its own, and a store of 20 one', () => {
  // Every unit worse. Nineteen units are too few to tell a real loss from chance, so nothing
  // fails, and the report says the small-store stratum was not guarded either.
  const nineteen = guards(store('tiny', repeat(19, -1)));
  expect(nineteen.stores).toEqual([{ name: 'tiny', units: 19, guard: 'none' }]);
  expect(nineteen.smallStores).toEqual({ stores: 1, units: 19, guard: 'unavailable' });
  expect(nineteen.failed).toEqual([]);
  expect(nineteen.notGuarded).toContain('stores under 100 units');

  const twenty = guards(store('small', repeat(20, -1)));
  expect(twenty.stores[0]).toMatchObject({ units: 20, guard: 'fail', paired: { high: -1 } });
  expect(twenty.smallStores).toMatchObject({ units: 20, guard: 'fail' });
  expect(twenty.failed).toEqual(['store small', 'stores under 100 units']);
});

it('counts stores under 20 units through the small-store stratum', () => {
  // Three stores of ten units, each too small for its own guard; together they are 30 units.
  const result = guards(
    store('a', repeat(10, -1)),
    store('b', repeat(10, -1)),
    store('c', repeat(10, 0))
  );
  expect(result.stores.map(({ guard }) => guard)).toEqual(['none', 'none', 'none']);
  expect(result.smallStores).toMatchObject({ stores: 3, units: 30, guard: 'fail' });
  expect(result.failed).toEqual(['stores under 100 units']);
});

it('fails the one store that lost while the pooled figure gains', () => {
  // The sprint 113 shape: a large store gains 90 of 300 units, another loses 30 of 120.
  const result = guards(
    store('gains', [...repeat(90, 1), ...repeat(210, 0)]),
    store('loses', [...repeat(30, -1), ...repeat(90, 0)])
  );
  const pooled = (90 - 30) / 420;
  expect(pooled).toBeGreaterThan(0);
  expect(result.stores.map(({ name, guard }) => [name, guard])).toEqual([
    ['gains', 'pass'],
    ['loses', 'fail'],
  ]);
  expect(result.stores[1].paired?.high).toBeLessThan(0);
  // Both stores hold 100 units or more and every table is large, so no stratum holds a unit.
  expect(result.failed).toEqual(['store loses']);
  expect(result.notGuarded).toEqual(['stores under 100 units', 'tables under 50 eligible rows']);
});

it('fails the small-table stratum when the loss sits in small tables across large stores', () => {
  // Each store gains overall, so each passes its own guard. The 30 units whose target table held
  // under 50 eligible rows all lost: a new project's first weeks inside a large record.
  const change = [...repeat(15, -1), ...repeat(45, 1), ...repeat(90, 0)];
  const rows = [...repeat(15, GUARD_LIMITS.smallTableRows - 1), ...repeat(135, BIG_TABLE)];
  const result = guards(store('one', change, rows), store('two', change, rows));
  expect(result.stores.map(({ guard }) => guard)).toEqual(['pass', 'pass']);
  expect(result.smallTables).toMatchObject({ units: 30, guard: 'fail', paired: { high: -1 } });
  expect(result.failed).toEqual(['tables under 50 eligible rows']);
});

it('pairs each small-table unit with itself when small and large tables alternate', () => {
  // Every small-table unit lost and every large-table unit gained, turn about. Paired one place
  // off, each loss would meet its neighbour's gain and the stratum would read as unchanged.
  const change = Array.from({ length: 40 }, (_, index) => (index % 2 ? 1 : -1));
  const rows = change.map((delta) => (delta < 0 ? 10 : BIG_TABLE));
  const result = guards(store('mixed', change, rows));
  expect(result.stores[0]).toMatchObject({ units: 40, guard: 'pass', paired: { mean: 0 } });
  expect(result.smallTables).toMatchObject({ units: 20, guard: 'fail', paired: { mean: -1 } });
});

it('counts a table of exactly 50 eligible rows as large', () => {
  const change = [...repeat(20, -1), ...repeat(60, 1), ...repeat(70, 0)];
  const rows = [...repeat(20, GUARD_LIMITS.smallTableRows), ...repeat(130, BIG_TABLE)];
  expect(guards(store('edge', change, rows)).smallTables).toEqual({
    units: 0,
    guard: 'unavailable',
  });
});

it.each([20, 400])(
  'passes a store of %d units with three worse and none better: the admitted blind spot',
  (units) => {
    // More than 2.5% of bootstrap resamples miss all three changed units, so the upper bound is
    // exactly 0 and the guard cannot fail. Four changed units are enough to fail it.
    const three = guards(store('blind', [...repeat(3, -1), ...repeat(units - 3, 0)]));
    expect(three.stores[0]).toMatchObject({ guard: 'pass', paired: { high: 0 } });
    expect(three.stores[0].paired?.mean).toBeLessThan(0);
    const four = guards(store('seen', [...repeat(4, -1), ...repeat(units - 4, 0)]));
    expect(four.stores[0].guard).toBe('fail');
  }
);

it('refuses units whose eligible-row count is missing or differs between the builds', () => {
  const missing = store('s', repeat(20, 0));
  delete (missing.baseline[0] as Partial<Unit>).eligibleRows;
  expect(() => storeGuards([missing])).toThrow(/eligible-row count/);
  const differs = store('s', repeat(20, 0));
  differs.candidate[0].eligibleRows = 10;
  expect(() => storeGuards([differs])).toThrow(/eligible-row count/);
  expect(() => storeGuards([store('s', [0]), store('s', [0])])).toThrow(/distinct names/);
});
