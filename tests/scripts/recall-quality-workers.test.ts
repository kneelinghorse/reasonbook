// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A sharded recall run must give the unsharded run's figures, which depend on unit order.
// ABOUTME: Pins how a store's shards are merged and how many shards a store gets.

// Without an import or export, TypeScript would put this file's names in one scope with every
// other such test file, and whichever compiled second would fail.
export {};

const { ROWS_PER_SHARD, mergeShards, shardCount } = require('../../scripts/recall-quality-workers');
const { surfaces } = require('../../scripts/recall-quality-report');

const labels = { queries: 4 };
const v2 = { rule: 'v2: fixture', counts: { rows: 4 } };
const unit = (order: number, type: string, score: number) => ({
  id: JSON.stringify([`decision:${order}`, type]),
  order,
  positives: 1,
  hits: score,
  score,
});

/** One shard's receipt: `orders` are the query ordinals it scored. */
function part(orders: number[], first: boolean, scoreOf: (order: number) => number) {
  const side = () => ({
    recall: Object.fromEntries(
      surfaces.map((surface: string) => [
        surface,
        orders.flatMap((order) =>
          // A query with two target types gives two units, which must stay together and in order.
          order === 2
            ? [unit(order, 'decision', scoreOf(order)), unit(order, 'learning', scoreOf(order))]
            : [unit(order, 'decision', scoreOf(order))]
        ),
      ])
    ),
    queryTimes: Object.fromEntries(
      surfaces.map((surface: string) => [surface, orders.map(() => 1)])
    ),
    productionHooks: orders.map((order) => ({ id: `production-${order}`, order })),
    cells: orders.map((order) => ({ id: `cell-${order}`, order })),
    hookTimes: first ? { firstPrompt: [], laterPrompt: [] } : null,
    answers: first ? { populations: {}, integrity: {} } : null,
  });
  return { projectId: 'fixture', labels, v2, baseline: side(), candidate: side() };
}
const scoreOf = (order: number): number => Number(order % 3 === 0);

it('restores the unsharded order, so the seeded intervals do not depend on the shard count', () => {
  const whole = mergeShards([part([0, 1, 2, 3, 4, 5], true, scoreOf)]);
  const sharded = mergeShards([
    part([0, 3], true, scoreOf),
    part([1, 4], false, scoreOf),
    part([2, 5], false, scoreOf),
  ]);
  expect(sharded.baseline.recall).toEqual(whole.baseline.recall);
  expect(sharded.baseline.productionHooks).toEqual(whole.baseline.productionHooks);
  expect(sharded.candidate.cells.map(({ id }: { id: string }) => id)).toEqual(
    [0, 1, 2, 3, 4, 5].map((order) => `cell-${order}`)
  );
  const ids = sharded.baseline.recall.searchR10.map(({ id }: { id: string }) => id);
  expect(ids).toEqual([
    '["decision:0","decision"]',
    '["decision:1","decision"]',
    '["decision:2","decision"]',
    '["decision:2","learning"]',
    '["decision:3","decision"]',
    '["decision:4","decision"]',
    '["decision:5","decision"]',
  ]);
  // The ordinal is the merge's own; it is not part of a unit.
  expect(sharded.baseline.recall.searchR10[0]).not.toHaveProperty('order');
});

it('keeps every timing sample and takes the whole-store checks from the first shard', () => {
  const merged = mergeShards([part([0, 2], true, scoreOf), part([1, 3], false, scoreOf)]);
  expect(merged.baseline.queryTimes.searchR10).toHaveLength(4);
  expect(merged.baseline.answers).toEqual({ populations: {}, integrity: {} });
  expect(merged.candidate.hookTimes).toEqual({ firstPrompt: [], laterPrompt: [] });
  expect(merged).toMatchObject({ projectId: 'fixture', labels, v2 });
});

it('refuses shards that disagree on the labels, or a first shard without its checks', () => {
  const other = part([1], false, scoreOf);
  other.labels = { queries: 5 };
  expect(() => mergeShards([part([0], true, scoreOf), other])).toThrow(/disagree on its labels/);
  const foreign = { ...part([1], false, scoreOf), projectId: 'another' };
  expect(() => mergeShards([part([0], true, scoreOf), foreign])).toThrow(/disagree/);
  expect(() => mergeShards([part([0], false, scoreOf)])).toThrow(/answer checks/);
});

it('gives a store one shard per 400 rows, up to the maximum, and never less than one', () => {
  const store = (decisions: number, learnings = 0, missions = 0) => ({
    corpus: {
      decisions: Array(decisions).fill({}),
      learnings: Array(learnings).fill({}),
      missions: Array(missions).fill({}),
    },
  });
  expect(ROWS_PER_SHARD).toBe(400);
  expect(shardCount(store(0), 8)).toBe(1);
  expect(shardCount(store(400), 8)).toBe(1);
  expect(shardCount(store(300, 100, 1), 8)).toBe(2);
  expect(shardCount(store(5000), 8)).toBe(8);
  // One shard is the unsharded run, whatever the store's size.
  expect(shardCount(store(5000), 1)).toBe(1);
});
