// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks that the pre-registered tuning experiment never selects against held-out rows.
// ABOUTME: Exercises the paired guards and keeps row-level evidence out of its public receipt.

const { evaluateGrid } = require('../../scripts/tune-recall-quality');

interface Tuning {
  keywordCap: number;
  keywordSelection: string;
  poolMultiplier: number;
  citationRankCap: number;
}

type Half = 'tune' | 'test';
const testSurfaces = ['searchR10', 'searchR5', 'missionR5', 'firstPromptR5', 'laterPromptR3'];
const privateRow = 'PRIVATE_CITING_ROW';
const preferred = {
  keywordCap: 16,
  keywordSelection: 'first',
  poolMultiplier: 10,
  citationRankCap: 32,
};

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

function unit(half: Half, id: number, hit: boolean) {
  const score = {
    id: `${privateRow}-${half}-${id}`,
    positives: 1,
    hits: Number(hit),
    score: Number(hit),
    found: [hit],
  };
  const ageBand = ['under1Day', '30To90Days', 'over90Days'][id % 3];
  return { ...score, half, age: { [ageBand]: score } };
}

function arm(
  half: Half,
  hit: (metric: string) => boolean,
  options: { searchMs?: number; ages?: number[] } = {}
) {
  const metrics = half === 'test' ? testSurfaces : ['searchR10'];
  const ages = options.ages ?? [0, 1, 2];
  const recall = Object.fromEntries(
    metrics.map((metric) => [metric, ages.map((id) => unit(half, id, hit(metric)))])
  );
  const misses = recall.searchR10.reduce((sum, { positives, hits }) => sum + positives - hits, 0);
  return {
    recall,
    queryTimes: { searchR10: ages.map(() => options.searchMs ?? 1) },
    ...(half === 'test' && { missClasses: missClasses({ outsideCandidatePool: misses }) }),
  };
}

const workerReceipt = (baseline: ReturnType<typeof arm>, candidates: ReturnType<typeof arm>[]) => [
  // The same private row identities can occur in independently registered stores.
  { projectId: 'fixture-a', baseline, candidates },
  { projectId: 'fixture-b', baseline, candidates },
];

it('evaluates all 18 settings, remeasures two citation caps, then opens the test half for only the tune winner', async () => {
  const evaluate = jest.fn(async (half: Half, settings: Tuning[]) => {
    const baseline = arm(half, () => false);
    return workerReceipt(
      baseline,
      settings.map((tuning) =>
        arm(
          half,
          (metric) =>
            metric === 'searchR10' && tuning.poolMultiplier >= 10 && tuning.citationRankCap === 32
        )
      )
    );
  });
  const report = await evaluateGrid(evaluate);
  expect(evaluate.mock.calls.map(([half, settings]) => [half, settings.length])).toEqual([
    ['tune', 18],
    ['tune', 2],
    ['test', 1],
  ]);
  expect(new Set(evaluate.mock.calls[0][1].map((setting) => JSON.stringify(setting))).size).toBe(
    18
  );
  expect(evaluate.mock.calls[1][1]).toEqual([preferred, { ...preferred, citationRankCap: 10 }]);
  expect(evaluate.mock.calls[2][1]).toEqual([preferred]);
  expect(report.tuneEvaluations).toHaveLength(20);
  expect(report.selected).toEqual(preferred);
  expect(report.test.recall.searchR10).toMatchObject({
    baseline: { mean: 0, units: 6 },
    candidate: { mean: 1, units: 6 },
    paired: { low: 1, high: 1 },
  });
  expect(report.test.searchR10Hits).toMatchObject({
    foundByBoth: 0,
    rescuedByCandidate: 6,
    lostByCandidate: 0,
    missedByBoth: 0,
    positives: 6,
    age: { over90Days: { rescuedByCandidate: 2, positives: 2 } },
  });
  expect(report.eligibleForSealed).toBe(true);
  expect(JSON.stringify(report)).not.toMatch(new RegExp(privateRow + '|positiveIds|"found":'));
});

it('can select the tighter citation cap only from its tune evaluation', async () => {
  const evaluate = jest.fn(async (half: Half, settings: Tuning[]) =>
    workerReceipt(
      arm(half, () => false),
      settings.map(({ citationRankCap }) =>
        arm(half, (metric) => metric === 'searchR10' && citationRankCap === 10)
      )
    )
  );
  const report = await evaluateGrid(evaluate);
  expect(report.selected).toEqual({
    ...preferred,
    poolMultiplier: 5,
    citationRankCap: 10,
  });
  expect(evaluate.mock.calls[2]).toEqual(['test', [report.selected]]);
});

it('uses the smaller pool when exactly equal recall rounds to different floats', async () => {
  const inThirds = (run: ReturnType<typeof arm>, hits: number[]) => {
    run.recall.searchR10 = run.recall.searchR10.map((row, index) => ({
      ...row,
      positives: 3,
      hits: hits[index],
      score: hits[index] / 3,
      found: [0, 1, 2].map((label) => label < hits[index]),
    }));
    return run;
  };
  const evaluate = jest.fn(async (half: Half, settings: Tuning[]) => {
    const baseline = arm(half, () => false);
    const candidates = settings.map((setting) => {
      const trial = arm(half, () => false);
      if (half === 'test') return trial;
      const tied =
        setting.keywordCap === 16 &&
        setting.keywordSelection === 'first' &&
        setting.citationRankCap === 32 &&
        setting.poolMultiplier <= 10;
      const hits = !tied ? [0, 0, 0] : setting.poolMultiplier === 5 ? [1, 3, 3] : [3, 3, 1];
      return inThirds(trial, hits);
    });
    return [
      {
        projectId: 'fixture',
        baseline: half === 'tune' ? inThirds(baseline, [0, 0, 0]) : baseline,
        candidates,
      },
    ];
  });
  const report = await evaluateGrid(evaluate);
  const [smallerPool, largerPool] = report.tuneEvaluations;
  expect(largerPool.searchR10.candidate.mean).toBeGreaterThan(smallerPool.searchR10.candidate.mean);
  expect(report.selected).toEqual({ ...preferred, poolMultiplier: 5 });
  expect(evaluate.mock.calls[2]).toEqual(['test', [report.selected]]);
});

it.each([false, true])(
  'reconciles pooled held-out miss classes (corrupted=%s)',
  async (corrupted) => {
    const evaluate = async (half: Half, settings: Tuning[]) => {
      const before = arm(half, () => false);
      const candidate = arm(half, () => false);
      if (half === 'tune')
        return workerReceipt(
          before,
          settings.map(() => candidate)
        );
      before.recall.searchR10[0] = unit(half, 0, true);
      return [
        {
          projectId: 'fixture-a',
          baseline: before,
          candidates: [
            {
              ...candidate,
              missClasses: missClasses({ supersededAtCutoff: 1, noKeywordOverlap: 2 }),
            },
          ],
        },
        {
          projectId: 'fixture-b',
          baseline: before,
          candidates: [
            { ...candidate, missClasses: missClasses({ outsideCandidatePool: corrupted ? 4 : 3 }) },
          ],
        },
      ];
    };
    if (corrupted) {
      await expect(evaluateGrid(evaluate)).rejects.toThrow(/miss classes.*reconcile/i);
    } else {
      const report = await evaluateGrid(evaluate);
      expect(report.test.searchR10Hits).toMatchObject({ lostByCandidate: 2, missedByBoth: 4 });
      expect(report.test.missClasses).toEqual(
        missClasses({ supersededAtCutoff: 1, noKeywordOverlap: 2, outsideCandidatePool: 3 })
      );
    }
  }
);

it('keeps negative, unavailable, changed hook and too-slow guards explicit', async () => {
  const evaluate = async (half: Half, settings: Tuning[]) => {
    const before = arm(half, (metric) => metric === 'missionR5', { ages: [0, 1] });
    return workerReceipt(
      before,
      settings.map(() =>
        arm(half, (metric) => ['searchR10', 'firstPromptR5'].includes(metric), {
          ages: [0, 1],
          searchMs: 1.201,
        })
      )
    );
  };
  const report = await evaluateGrid(evaluate);
  expect(report.test.guards).toMatchObject({
    searchR10: 'pass',
    searchR5: 'pass',
    missionR5: 'fail',
    age30To90Days: 'pass',
    ageOver90Days: 'unavailable',
    firstPromptR5: 'fail',
    laterPromptR3: 'pass',
    searchP95: 'fail',
  });
  expect(report.eligibleForSealed).toBe(false);
});

it.each(['different cohort', 'tune row on test', 'missing timing', 'a repeated tune identity'])(
  'rejects a worker receipt with %s instead of publishing a paired decision',
  async (corruption) => {
    const evaluate = async (half: Half, settings: Tuning[]) => {
      const before = arm(half, () => false);
      const candidates = settings.map(() => arm(half, () => true));
      if (half === 'test') {
        if (corruption === 'different cohort') candidates[0].recall.searchR10[0].id = 'different';
        if (corruption === 'tune row on test') candidates[0].recall.searchR10[0].half = 'tune';
        if (corruption === 'missing timing') candidates[0].queryTimes.searchR10.pop();
        if (corruption === 'a repeated tune identity') {
          before.recall.searchR10[0].id = unit('tune', 0, false).id;
          candidates[0].recall.searchR10[0].id = before.recall.searchR10[0].id;
        }
      }
      return workerReceipt(before, candidates);
    };
    await expect(evaluateGrid(evaluate)).rejects.toThrow(/measurement|half|timing/i);
  }
);

it('rejects equally missing rows in both arms of the citation round', async () => {
  const evaluate = async (half: Half, settings: Tuning[]) => {
    const options = { ages: settings.length === 2 ? [0, 1] : [0, 1, 2] };
    return workerReceipt(
      arm(half, () => false, options),
      settings.map(() => arm(half, () => true, options))
    );
  };
  await expect(evaluateGrid(evaluate)).rejects.toThrow(/tune cohort/);
});
