// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A ledger line keeps every v1 field and adds one object per series the report gained.
// ABOUTME: The trend compares a series only when both lines carry it, on the stores they share.

// Without an import or export, TypeScript would put this file's names in one scope with every
// other such test file, and whichever compiled second would fail.
export {};

const { ledgerEntry, measurementTrend, surfaces } = require('../../scripts/recall-quality-report');

const answerNames = ['supersession', 'supersededShown', 'buildsOn', 'buildsOnEligible', 'mission'];
const cellNames = ['fullTop10', 'fullTop5', 'sentenceTop10', 'sentenceTop5', 'maskedSentenceTop5'];
const headline = ['fullTop10', 'maskedSentenceTop5'];
const bands = ['30To90Days', 'over90Days'];

const level = (mean: number, units: number) => ({ units, mean, low: mean, high: mean });
// The baseline build scores a fifth lower throughout: a line keeps the release build's level.
const sides = (mean: number, units: number) => ({
  baseline: level(mean - 0.2, units),
  candidate: level(mean, units),
  paired: { units, mean: 0.2, low: 0.19, high: 0.21 },
});
const each = <T>(names: string[], value: (name: string) => T): Record<string, T> =>
  Object.fromEntries(names.map((name) => [name, value(name)]));

interface Store {
  projectId: string;
  units: number;
  /** The release build's level on v1 search and in every v2 cell. */
  v1: number;
  v2: number;
}

/** A measurement report over `stores`, with only the fields a ledger line is made from. */
function report(measuredAt: string, stores: Store[]) {
  const total = stores.reduce((sum, { units }) => sum + units, 0);
  return {
    measuredAt,
    host: 'fixture-host',
    baseline: { commit: 'a', buildHash: 'b' },
    candidate: { commit: 'c', buildHash: 'd' },
    storeSetHash: 'hash',
    recall: {
      pooled: { all: each(surfaces, () => sides(0.8, total)) },
      projects: stores.map(({ projectId, units, v1 }) => ({
        projectId,
        metrics: { all: each(surfaces, () => sides(v1, units)) },
      })),
    },
    answers: {
      pooled: { populations: each(answerNames, () => sides(0.6, total)), integrity: {} },
      projects: stores.map(({ projectId }) => ({
        projectId,
        metrics: { populations: each(answerNames, () => sides(0.6, 4)) },
      })),
    },
    v2: {
      labelRule: 'v2: fixture',
      cells: each(cellNames, () => sides(0.7, total)),
      oldBands: each(bands, () =>
        each(headline, () => ({
          ...sides(0.4, 16),
          power: { units: 16, detectableChange: 0.26, statement: 'words' },
        }))
      ),
      replay: {
        clock: measuredAt,
        byAge: each(bands, () => each(headline, () => ({ ...sides(0.5, 30), power: {} }))),
        withinUnit: each(headline, () => ({
          atCitingTime: level(0.7, 40),
          atCloseClock: level(0.6, 40),
          change: { units: 40, mean: -0.1, low: -0.12, high: -0.08 },
        })),
      },
      projects: stores.map(({ projectId, units, v2 }) => ({
        projectId,
        cells: each(cellNames, () => ({
          baseline: { units, mean: v2 - 0.2 },
          candidate: { units, mean: v2 },
        })),
        oldBands: {
          // A tenth of the store's units are in this band.
          '30To90Days': each(headline, () => ({
            baseline: { units: units / 10, mean: v2 - 0.2 },
            candidate: { units: units / 10, mean: v2 },
          })),
          // No unit of this store is in the oldest band.
          over90Days: each(headline, () => ({ baseline: null, candidate: null })),
        },
      })),
    },
    guards: { searchR10: {}, searchR5: {}, failed: ['searchR5: store Small'], guarded: 6 },
    trend: null,
  };
}

// Two stores are in both lines, with 10 and 30 units, so a weighted mean differs from a plain one.
const shared = { projectId: 'shared', units: 10, v1: 0.5, v2: 0.25 };
const large = { projectId: 'shared-large', units: 30, v1: 1, v2: 1 };
const earlier = report('earlier', [shared, large, { projectId: 'lost', units: 30, v1: 0, v2: 0 }]);
const later = report('later', [
  { ...shared, v1: 0.75, v2: 0.5 },
  { ...large, v1: 0.5, v2: 0.5 },
  { projectId: 'added', units: 20, v1: 0, v2: 0 },
]);

/** The line as the measurement wrote it before the v2 series existed. */
function schemaOne(line: Record<string, any>) {
  const { v2, guards, ...kept } = line;
  expect(v2 && guards).toBeTruthy();
  return {
    ...kept,
    schemaVersion: 1,
    projects: line.projects.map(({ projectId, recall, answers }: Record<string, unknown>) => ({
      projectId,
      recall,
      answers,
    })),
  };
}

it('keeps every v1 field of a line where it was, and adds an object per new series', () => {
  const line = ledgerEntry(later, 'sprint-2', 'close');
  expect(Object.keys(line)).toEqual([
    'schemaVersion',
    'sprint',
    'point',
    'measuredAt',
    'host',
    'baseline',
    'candidate',
    'storeSetHash',
    'projects',
    'searchR10',
    'answers',
    'trend',
    'v2',
    'guards',
  ]);
  expect(line).toMatchObject({ schemaVersion: 2, sprint: 'sprint-2', point: 'close' });
  expect(line.searchR10).toBe(later.recall.pooled.all.searchR10);
  expect(line.answers).toBe(later.answers.pooled);
  expect(line.projects[0]).toEqual({
    projectId: 'shared',
    recall: each(surfaces, () => ({ units: 10, mean: 0.75 })),
    answers: each(answerNames, () => ({ units: 4, mean: 0.6 })),
    cells: each(cellNames, () => ({ units: 10, mean: 0.5 })),
    oldBands: {
      '30To90Days': each(headline, () => ({ units: 1, mean: 0.5 })),
      over90Days: each(headline, () => ({ units: 0, mean: null })),
    },
  });

  // Levels are the release build's. A band keeps its paired difference and what it could detect.
  expect(line.v2.labelRule).toBe('v2: fixture');
  expect(line.v2.cells).toEqual(each(cellNames, () => ({ units: 60, mean: 0.7 })));
  expect(line.v2.oldBands.over90Days.fullTop10).toEqual({
    units: 16,
    mean: 0.4,
    paired: { units: 16, mean: 0.2, low: 0.19, high: 0.21 },
    detectableChange: 0.26,
  });
  // Replay recall is not comparable across closes, so the line holds only differences.
  expect(line.v2.replay).toEqual({
    clock: 'later',
    byAge: each(bands, () =>
      each(headline, () => ({ paired: { units: 30, mean: 0.2, low: 0.19, high: 0.21 } }))
    ),
    withinUnit: each(headline, () => ({ units: 40, mean: -0.1, low: -0.12, high: -0.08 })),
  });
  // With no failure, the count tells "none failed" from "none could be applied".
  expect(line.guards).toEqual({ failed: ['searchR5: store Small'], guarded: 6 });
  // A line is stored as JSON and read back as it was written.
  expect(JSON.parse(JSON.stringify(line))).toEqual(line);
});

it('compares the v2 series on the stores two lines share, weighted by units', () => {
  const trend = measurementTrend(
    ledgerEntry(earlier, 'sprint-1', 'close'),
    ledgerEntry(later, 'sprint-2', 'close')
  );
  expect(trend).toMatchObject({
    previousAt: 'earlier',
    shared: ['shared', 'shared-large'],
    removed: ['lost'],
    added: ['added'],
  });
  // 10 units at 0.5 and 30 at 1, then 10 at 0.75 and 30 at 0.5. A plain mean of the two stores
  // would give 0.75 and 0.625, and the store only the earlier line measured would pull 0.875 down.
  expect(trend.recall.searchR10).toEqual({ before: 0.875, after: 0.5625 });
  expect(trend.cells).toEqual(each(cellNames, () => ({ before: 0.8125, after: 0.5 })));
  expect(trend.oldBands).toEqual({
    '30To90Days': each(headline, () => ({ before: 0.8125, after: 0.5 })),
    over90Days: each(headline, () => ({ before: null, after: null })),
  });
  expect(trend).not.toHaveProperty('replay');
});

it('still reads a schema 1 line, and compares no series that line does not carry', () => {
  const previous = schemaOne(ledgerEntry(earlier, 'sprint-1', 'close'));
  const trend = measurementTrend(previous, ledgerEntry(later, 'sprint-2', 'close'));
  expect(trend.recall.searchR10).toEqual({ before: 0.875, after: 0.5625 });
  expect(trend.answers.mission).toEqual({ before: 0.6, after: 0.6 });
  expect(trend.cells).toBeNull();
  expect(trend.oldBands).toBeNull();
});
