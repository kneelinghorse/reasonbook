// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reduces paired retrieval and answer observations to publishable statistics.
// ABOUTME: Stored trend points carry aggregate counts by project, without query or row identities.

const { interval } = require('./retrieval-quality-metrics');

const surfaces = [
  'searchR10',
  'searchMrr10',
  'searchR5',
  'searchFullR5',
  'missionR5',
  'firstPromptR5',
  'laterPromptR3',
];
const ageBands = ['under1Day', '1To29Days', '30To90Days', 'over90Days'];
const halves = ['all', 'tune', 'test'];
const answerNames = ['supersession', 'supersededShown', 'buildsOn', 'buildsOnEligible', 'mission'];
const v2LabelSource = 'scripts/recall-quality-labels.js';

function pairScores(before, after) {
  if (
    before.length !== after.length ||
    new Set(before.map(({ id }) => id)).size !== before.length ||
    before.some(
      (unit, index) => unit.id !== after[index].id || unit.positives !== after[index].positives
    )
  )
    throw new Error('Paired measurement unit identities or label counts differ');
  if (!before.length) return { baseline: null, candidate: null, paired: null };
  const summarize = (units) => ({
    ...interval(units.map(({ score }) => score)),
    positives: units.reduce((sum, unit) => sum + unit.positives, 0),
    hits: units.reduce((sum, unit) => sum + unit.hits, 0),
  });
  return {
    baseline: summarize(before),
    candidate: summarize(after),
    paired: interval(after.map((unit, index) => unit.score - before[index].score)),
  };
}

function combine(stores, side, select) {
  return stores.flatMap((store) =>
    select(store[side]).map((unit) => ({ ...unit, id: JSON.stringify([store.projectId, unit.id]) }))
  );
}

function paired(stores, select) {
  return pairScores(combine(stores, 'baseline', select), combine(stores, 'candidate', select));
}

function recallFor(stores) {
  return Object.fromEntries(
    halves.map((half) => [
      half,
      Object.fromEntries(
        surfaces.map((surface) => {
          const select = (run) =>
            run.recall[surface].filter((unit) => half === 'all' || unit.half === half);
          return [
            surface,
            {
              ...paired(stores, select),
              age: Object.fromEntries(
                ageBands.map((age) => [
                  age,
                  paired(stores, (run) =>
                    select(run).flatMap((unit) => (unit.age[age] ? [unit.age[age]] : []))
                  ),
                ])
              ),
            },
          ];
        })
      ),
    ])
  );
}

function productionHooksFor(stores) {
  return Object.fromEntries(
    ['firstPrompt', 'laterPrompt'].map((surface) => [
      surface,
      Object.fromEntries(
        ['selected', 'emitted'].map((metric) => {
          const select = (run) =>
            run.productionHooks.map(({ id, positives, [surface]: scores }) => ({
              id,
              positives,
              ...scores[metric],
            }));
          const before = combine(stores, 'baseline', select);
          const after = combine(stores, 'candidate', select);
          const result = pairScores(before, after);
          if (result.baseline)
            result.baseline.items = before.reduce((n, unit) => n + unit.items, 0);
          if (result.candidate)
            result.candidate.items = after.reduce((n, unit) => n + unit.items, 0);
          return [metric, result];
        })
      ),
    ])
  );
}

function answersFor(stores) {
  const integrity = (side) => {
    const stats = stores.map((store) => store[side].answers.integrity);
    return Object.fromEntries(
      Object.keys(stats[0] ?? {}).map((key) => [
        key,
        key === 'maxHops'
          ? Math.max(...stats.map((row) => row[key]))
          : stats.reduce((sum, row) => sum + row[key], 0),
      ])
    );
  };
  return {
    populations: Object.fromEntries(
      answerNames.map((name) => [name, paired(stores, (run) => run.answers.populations[name])])
    ),
    integrity: { baseline: integrity('baseline'), candidate: integrity('candidate') },
  };
}

function timingsFor(stores) {
  const summary = (samples) => {
    const sorted = [...samples].sort((a, b) => a - b);
    const quantile = (p) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
    return sorted.length
      ? { samples: sorted.length, medianMs: quantile(0.5), p95Ms: quantile(0.95) }
      : { samples: 0, medianMs: null, p95Ms: null };
  };
  return Object.fromEntries(
    ['baseline', 'candidate'].map((side) => [
      side,
      {
        query: Object.fromEntries(
          surfaces.map((name) => [
            name,
            summary(stores.flatMap((store) => store[side].queryTimes[name])),
          ])
        ),
        deadline: Object.fromEntries(
          ['firstPrompt', 'laterPrompt'].map((name) => {
            const samples = stores.flatMap((store) => store[side].hookTimes[name]);
            return [
              name,
              {
                ...summary(samples.map(({ wallMs }) => wallMs)),
                query: summary(
                  samples.flatMap(({ queryMs }) => (queryMs == null ? [] : [queryMs]))
                ),
                misses: samples.filter(({ deadline }) => deadline).length,
              },
            ];
          })
        ),
      },
    ])
  );
}

function summarizeStores(stores) {
  const grouped = (summarize) => ({
    pooled: summarize(stores),
    projects: stores.map((store) => ({ projectId: store.projectId, metrics: summarize([store]) })),
  });
  return {
    recall: grouped(recallFor),
    productionHooks: grouped(productionHooksFor),
    answers: grouped(answersFor),
    timing: grouped(timingsFor),
  };
}

function commonStoreTrend(previous, current) {
  const oldIds = new Set(previous.map(({ projectId }) => projectId));
  const newIds = new Set(current.map(({ projectId }) => projectId));
  const shared = [...newIds].filter((id) => oldIds.has(id)).sort();
  const common = new Set(shared);
  const mean = (projects) => {
    const measured = projects.filter(({ projectId }) => common.has(projectId));
    const total = measured.reduce((sum, { units }) => sum + units, 0);
    return total ? measured.reduce((sum, row) => sum + row.units * row.mean, 0) / total : null;
  };
  return {
    removed: [...oldIds].filter((id) => !newIds.has(id)).sort(),
    added: [...newIds].filter((id) => !oldIds.has(id)).sort(),
    shared,
    before: mean(previous),
    after: mean(current),
  };
}

function scorePoint(score) {
  return { units: score?.units ?? 0, mean: score?.mean ?? null };
}

const mapValues = (object, value) =>
  Object.fromEntries(Object.entries(object).map(([name, entry]) => [name, value(entry)]));
/** The release build's level in each of `cells`. */
const candidatePoints = (cells) => mapValues(cells, ({ candidate }) => scorePoint(candidate));
const knownHash = (hash) => (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) ? hash : null);

/**
 * One line of the trend ledger. The v1 fields stay as schema 1 wrote them; `v2` and `guards` are
 * the series schema 2 adds, and each project gains its own level in every cell and old band.
 */
function ledgerEntry(report, sprint, point) {
  const { v2 } = report;
  return {
    schemaVersion: 2,
    sprint,
    point,
    measuredAt: report.measuredAt,
    host: report.host,
    baseline: report.baseline,
    candidate: report.candidate,
    storeSetHash: report.storeSetHash,
    projects: report.recall.projects.map(({ projectId, metrics }, index) => ({
      projectId,
      recall: Object.fromEntries(
        surfaces.map((name) => [name, scorePoint(metrics.all[name]?.candidate)])
      ),
      answers: Object.fromEntries(
        answerNames.map((name) => [
          name,
          scorePoint(report.answers.projects[index].metrics.populations[name].candidate),
        ])
      ),
      cells: candidatePoints(v2.projects[index].cells),
      oldBands: mapValues(v2.projects[index].oldBands, candidatePoints),
    })),
    searchR10: report.recall.pooled.all.searchR10,
    answers: report.answers.pooled,
    trend: report.trend,
    v2: {
      labelRule: v2.labelRule,
      labelRuleHash: knownHash(report.labelRule?.v2Source?.[v2LabelSource]),
      cells: candidatePoints(v2.cells),
      oldBands: mapValues(v2.oldBands, (cells) =>
        mapValues(cells, ({ candidate, paired, power }) => ({
          ...scorePoint(candidate),
          paired,
          detectableChange: power.detectableChange ?? null,
        }))
      ),
      // Replay recall is not comparable across closes, so a line keeps only the differences.
      replay: {
        clock: v2.replay.clock,
        byAge: mapValues(v2.replay.byAge, (cells) =>
          mapValues(cells, ({ paired }) => ({ paired }))
        ),
        withinUnit: mapValues(v2.replay.withinUnit, ({ change }) => change),
      },
    },
    // With no failure, the count tells "none failed" from "none could be applied".
    guards: { failed: report.guards.failed, guarded: report.guards.guarded },
  };
}

function measurementTrend(previous, current) {
  const compare = (metricsOf, name) => {
    const projectPoints = (line) =>
      line.projects.flatMap((project) => {
        const metrics = metricsOf(project);
        return metrics?.[name] ? [{ projectId: project.projectId, ...metrics[name] }] : [];
      });
    return commonStoreTrend(projectPoints(previous), projectPoints(current));
  };
  const { shared, removed, added } = compare(({ recall }) => recall, 'searchR10');
  const summarize = (metricsOf, names) =>
    Object.fromEntries(
      names.map((name) => {
        const { before, after } = compare(metricsOf, name);
        return [name, { before, after }];
      })
    );
  const previousHash = knownHash(previous.v2?.labelRuleHash);
  const currentHash = knownHash(current.v2?.labelRuleHash);
  const v2UnavailableReason =
    !previousHash || !currentHash
      ? 'The v2 label rule hash is unknown for one or both ledger points.'
      : previousHash !== currentHash
        ? 'The v2 label rule changed between ledger points.'
        : null;
  const v2 = v2UnavailableReason ? null : current.v2;
  return {
    previousAt: previous.measuredAt,
    shared,
    removed,
    added,
    recall: summarize(({ recall }) => recall, surfaces),
    answers: summarize(({ answers }) => answers, answerNames),
    v2UnavailableReason,
    cells: v2 ? summarize(({ cells }) => cells, Object.keys(v2.cells)) : null,
    oldBands: v2
      ? Object.fromEntries(
          Object.entries(v2.oldBands).map(([band, cells]) => [
            band,
            summarize(({ oldBands }) => oldBands?.[band], Object.keys(cells)),
          ])
        )
      : null,
  };
}

module.exports = {
  ageBands,
  surfaces,
  v2LabelSource,
  pairScores,
  summarizeStores,
  commonStoreTrend,
  ledgerEntry,
  measurementTrend,
};
