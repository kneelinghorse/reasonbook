// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A ledger line keeps every v1 field and adds one object per series the report gained.
// ABOUTME: The trend compares a series only when both lines carry it, on the stores they share.

// Without an import or export, TypeScript would put this file's names in one scope with every
// other such test file, and whichever compiled second would fail.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const { ledgerEntry, measurementTrend, surfaces } = require('../../scripts/recall-quality-report');
const {
  readLedger,
  recordMeasurement,
  roadmapRow,
} = require('../../scripts/recall-quality-record');

const answerNames = ['supersession', 'supersededShown', 'buildsOn', 'buildsOnEligible', 'mission'];
const cellNames = ['fullTop10', 'fullTop5', 'sentenceTop10', 'sentenceTop5', 'maskedSentenceTop5'];
const headline = ['fullTop10', 'maskedSentenceTop5'];
const bands = ['30To90Days', 'over90Days'];
const rule = 'a'.repeat(64);
const newRule = 'b'.repeat(64);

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
function report(measuredAt: string, stores: Store[], labelRuleHash = rule) {
  const total = stores.reduce((sum, { units }) => sum + units, 0);
  return {
    measuredAt,
    host: 'fixture-host',
    baseline: { commit: 'a', buildHash: 'b' },
    candidate: { commit: 'c', buildHash: 'd' },
    storeSetHash: 'hash',
    registered: stores.length,
    use: { pooled: null },
    labelRule: { v2Source: { 'scripts/recall-quality-labels.js': labelRuleHash } },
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
  expect(line.v2.labelRuleHash).toBe(rule);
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
  expect(trend.v2UnavailableReason).toBeNull();
  expect(trend).not.toHaveProperty('replay');
});

it('still reads a schema 1 line, and compares no series that line does not carry', () => {
  const previous = schemaOne(ledgerEntry(earlier, 'sprint-1', 'close'));
  const trend = measurementTrend(previous, ledgerEntry(later, 'sprint-2', 'close'));
  expect(trend.recall.searchR10).toEqual({ before: 0.875, after: 0.5625 });
  expect(trend.answers.mission).toEqual({ before: 0.6, after: 0.6 });
  expect(trend.cells).toBeNull();
  expect(trend.oldBands).toBeNull();
  expect(trend.v2UnavailableReason).toMatch(/hash is unknown/i);
});

it('omits the v2 trend when the label hash changed even when the rule description matches', () => {
  const previous = ledgerEntry(earlier, 'sprint-1', 'close');
  const current = ledgerEntry(report('later', [shared], newRule), 'sprint-2', 'close');
  expect(previous.v2.labelRule).toBe(current.v2.labelRule);
  const trend = measurementTrend(previous, current);
  expect(trend.cells).toBeNull();
  expect(trend.oldBands).toBeNull();
  expect(trend.v2UnavailableReason).toMatch(/label rule changed/i);
  expect(trend.recall.searchR10).toEqual({ before: 0.5, after: 0.5 });
});

it.each([
  [true, false],
  [false, true],
  [true, true],
])(
  'omits the v2 trend when either hash is unknown (previous %s, current %s)',
  (omitPrevious, omitCurrent) => {
    const previous = ledgerEntry(earlier, 'sprint-1', 'close');
    const current = ledgerEntry(later, 'sprint-2', 'close');
    if (omitPrevious) delete previous.v2.labelRuleHash;
    if (omitCurrent) delete current.v2.labelRuleHash;
    const trend = measurementTrend(previous, current);
    expect(trend.cells).toBeNull();
    expect(trend.oldBands).toBeNull();
    expect(trend.v2UnavailableReason).toMatch(/hash is unknown/i);
    expect(trend.recall.searchR10).toEqual({ before: 0.875, after: 0.5625 });
  }
);

it('keeps the historical rows and uses one continued roadmap table per hash at publication', () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-rule-ledger-test-'));
  try {
    const research = path.join(checkout, 'rbook', 'research');
    const planning = path.join(checkout, 'rbook', 'planning');
    fs.mkdirSync(research, { recursive: true });
    fs.mkdirSync(planning, { recursive: true });
    const ledgerFile = path.join(research, 'recall-quality-ledger.jsonl');
    const roadmapFile = path.join(planning, 'phase-3-master-plan.md');
    const legacy = ledgerEntry(earlier, 'sprint-1', 'close');
    delete legacy.v2.labelRuleHash;
    // The writer retains even an existing line’s original JSON whitespace.
    const legacyLine = ' ' + JSON.stringify(legacy) + '\n';
    fs.writeFileSync(ledgerFile, legacyLine);
    fs.writeFileSync(
      roadmapFile,
      roadmapRow(earlier, legacy, '## 10. Measurement\n\n## 11. Other work\n', 'old.json')
    );
    const read = () => fs.readFileSync(roadmapFile, 'utf8');
    const legacyV2Table = read().match(/\| Sprint and point \| v2 units[^]*?(?=\n\n)/)?.[0];
    expect(legacyV2Table).toContain('| sprint-1 close |');
    const publish = (sprint: string, hash: string) =>
      recordMeasurement(
        report(sprint, [shared, large], hash),
        checkout,
        sprint,
        'close',
        path.join(research, `${sprint}.json`),
        readLedger(checkout)
      );
    const v2Tables = () => read().split('| Sprint and point | v2 units').slice(1);

    publish('sprint-2', rule);
    expect(v2Tables()).toHaveLength(2);
    expect(read()).toContain(legacyV2Table);
    expect(read()).toMatch(new RegExp(`label rule changed[^\\n]+${rule}`, 'i'));
    expect(v2Tables()[1]).toContain('| sprint-2 close | 40 |');

    publish('sprint-3', rule);
    expect(v2Tables()).toHaveLength(2);
    expect(v2Tables()[1]).toMatch(/\| sprint-2 close \| 40 [^\n]+\n\| sprint-3 close \| 40 /);

    publish('sprint-4', newRule);
    publish('sprint-5', rule);
    const [old, same, newer] = v2Tables();
    expect(v2Tables()).toHaveLength(3);
    expect(old).not.toContain('| sprint-2 close |');
    expect(same).toMatch(/\| sprint-3 close \| 40 [^\n]+\n\| sprint-5 close \| 40 /);
    expect(newer).toContain('| sprint-4 close | 40 |');
    expect(fs.readFileSync(ledgerFile, 'utf8').startsWith(legacyLine)).toBe(true);
    const published = readLedger(checkout).slice(1);
    expect(published.map(({ v2 }: { v2: { labelRuleHash: string } }) => v2.labelRuleHash)).toEqual([
      rule,
      rule,
      newRule,
      rule,
    ]);
    expect(published[0].v2.labelRuleBoundary).toMatch(/new label rule hash/i);
    expect(published[1].v2).not.toHaveProperty('labelRuleBoundary');
    expect(published[2].v2.labelRuleBoundary).toMatch(/new label rule hash/i);
    expect(published[3].v2).not.toHaveProperty('labelRuleBoundary');
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});
