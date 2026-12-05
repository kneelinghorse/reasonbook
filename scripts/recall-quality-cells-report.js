// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reduces the v2 cells, old-record bands and close-clock replay to publishable figures.
// ABOUTME: Adds the store guards and the one-line summary; unit keys never leave this module.

const { CELLS, MISSION_OBJECTIVE_CELL, REPLAY_CELLS } = require('./recall-quality-cells');
const { pairScores } = require('./recall-quality-report');
const { storeGuards } = require('./tune-recall-quality-report');

/**
 * The spread of per-unit paired differences assumed when a band's own spread is smaller. A release
 * that changes nothing has an observed spread of 0, which would claim any change is detectable.
 * From the planning probe: sprint 113's change in the 30-to-90-day band, and the recency ablation
 * in the band over 90 days.
 */
const PLANNING_SPREAD = Object.freeze({ '30To90Days': 0.373, over90Days: 0.31 });
const OLD_BANDS = Object.keys(PLANNING_SPREAD);
/** 80% power at a two-sided 95% level. */
const POWER_Z = 2.8;
const bandOf = (days) => (days < 30 ? null : days < 91 ? '30To90Days' : 'over90Days');
const eligible = (unit, index) => !unit.superseded[index];
const citingCells = [...CELLS.map(({ name }) => name), MISSION_OBJECTIVE_CELL];

/** One side's units for a cell, restricted to the positives `keep` selects. */
function scored(store, side, cell, when, keep) {
  return store[side].cells.flatMap((unit) => {
    const found = unit[when][cell];
    if (!found) return [];
    const picked = found.filter((_, index) => keep(unit, index));
    if (!picked.length) return [];
    const hits = picked.filter(Boolean).length;
    return [
      {
        id: JSON.stringify([store.projectId, unit.id]),
        positives: picked.length,
        hits,
        score: hits / picked.length,
        eligibleRows: unit.eligibleRows,
      },
    ];
  });
}

function paired(stores, cell, when, keep) {
  const side = (name) => stores.flatMap((store) => scored(store, name, cell, when, keep));
  return pairScores(side('baseline'), side('candidate'));
}

/** The smallest paired change a band's unit count can detect, by the larger of two spreads. */
function detectable(band, differences) {
  const units = differences.length;
  if (!units) return { units: 0, statement: 'no unit in this band' };
  const mean = differences.reduce((sum, value) => sum + value, 0) / units;
  const observed = Math.sqrt(
    differences.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, units - 1)
  );
  const spread = Math.max(observed, PLANNING_SPREAD[band]);
  const change = (POWER_Z * spread) / Math.sqrt(units);
  const changed = differences.filter((value) => value !== 0).length;
  // Points are rounded up to one decimal, so the words never promise more than the band has: a
  // band that cannot detect ten points never prints "10.0".
  const points = (Math.ceil(change * 1000 - 1e-6) / 10).toFixed(1);
  return {
    units,
    changedUnits: changed,
    observedSpread: observed,
    spreadUsed: spread,
    detectableChange: change,
    statement:
      (changed ? '' : 'no paired change observed; ') +
      (change <= 0.1
        ? `can detect a change of ${points} points`
        : `cannot detect a 10-point change: the smallest it can detect is ${points} points`),
  };
}

function withPower(stores, cell, when, keep, band) {
  const summary = paired(stores, cell, when, keep);
  const before = stores.flatMap((store) => scored(store, 'baseline', cell, when, keep));
  const after = stores.flatMap((store) => scored(store, 'candidate', cell, when, keep));
  const differences = after.map((unit, index) => unit.score - before[index].score);
  return { ...summary, power: detectable(band, differences) };
}

/**
 * The v2 block of the report. Positives superseded at the scoring clock are left out of every
 * denominator and counted apart: default search drops them, so no setting could find them.
 */
function cellsReport(stores, clock) {
  const replayEligible = (unit, index) => !unit.replaySuperseded[index];
  const inBand = (ages, band) => (unit, index) => bandOf(unit[ages][index]) === band;
  const both =
    (...tests) =>
    (unit, index) =>
      tests.every((test) => test(unit, index));
  const count = (flags) =>
    stores.reduce(
      (sum, store) =>
        sum + store.candidate.cells.reduce((n, unit) => n + unit[flags].filter(Boolean).length, 0),
      0
    );
  const labelled = stores.reduce(
    (sum, store) => sum + store.candidate.cells.reduce((n, unit) => n + unit.labelled, 0),
    0
  );
  const sumCounts = (pick) =>
    stores.reduce((total, store) => {
      for (const [key, value] of Object.entries(pick(store)))
        total[key] = (total[key] ?? 0) + value;
      return total;
    }, {});
  const sources = {};
  for (const store of stores) {
    for (const [name, { rows, positives }] of Object.entries(store.v2.counts.sources)) {
      sources[name] ??= { rows: 0, positives: 0 };
      sources[name].rows += rows;
      sources[name].positives += positives;
    }
  }
  const headline = REPLAY_CELLS.map(({ name }) => name);
  // One store's level on each build, without an interval: what the trend across closes reads.
  const level = (units) =>
    units.length
      ? {
          units: units.length,
          mean: units.reduce((sum, { score }) => sum + score, 0) / units.length,
        }
      : null;
  const levels = (store, cell, keep) => ({
    baseline: level(scored(store, 'baseline', cell, 'cells', keep)),
    candidate: level(scored(store, 'candidate', cell, 'cells', keep)),
  });
  // The same units at both clocks, on the release build: how much the passing of time costs.
  const withinUnit = (cell) => {
    const then = stores.flatMap((store) =>
      scored(store, 'candidate', cell, 'cells', replayEligible)
    );
    const now = stores.flatMap((store) =>
      scored(store, 'candidate', cell, 'replay', replayEligible)
    );
    const {
      baseline: atCitingTime,
      candidate: atCloseClock,
      paired: change,
    } = pairScores(then, now);
    return { atCitingTime, atCloseClock, change };
  };
  return {
    labelRule: stores[0]?.v2.rule ?? null,
    labels: {
      citingRows: stores.reduce((sum, store) => sum + store.v2.counts.rows, 0),
      units: stores.reduce((sum, store) => sum + store.candidate.cells.length, 0),
      positives: labelled,
      supersededAtCitingTime: count('superseded'),
      // Each source by itself; the sources overlap and do not add up.
      sources,
    },
    cells: Object.fromEntries(
      citingCells.map((name) => [name, paired(stores, name, 'cells', eligible)])
    ),
    oldBands: Object.fromEntries(
      OLD_BANDS.map((band) => [
        band,
        Object.fromEntries(
          headline.map((cell) => [
            cell,
            withPower(stores, cell, 'cells', both(eligible, inBand('ageDays', band)), band),
          ])
        ),
      ])
    ),
    replay: {
      clock,
      comparability:
        'Recall at the close clock is not comparable across closes, because every positive is older at each one. Only the paired difference inside one close is. This series is never merged with the citing-time bands.',
      supersededAtCloseClock: count('replaySuperseded'),
      byAge: Object.fromEntries(
        OLD_BANDS.map((band) => [
          band,
          Object.fromEntries(
            headline.map((cell) => [
              cell,
              withPower(
                stores,
                cell,
                'replay',
                both(replayEligible, inBand('replayAgeDays', band)),
                band
              ),
            ])
          ),
        ])
      ),
      withinUnit: Object.fromEntries(headline.map((cell) => [cell, withinUnit(cell)])),
      // Paths by which the replay can find a record for a reason the citing time did not have.
      caveats: sumCounts((store) => store.v2.replayCaveats),
    },
    projects: stores.map((store) => ({
      projectId: store.projectId,
      cells: Object.fromEntries(citingCells.map((name) => [name, levels(store, name, eligible)])),
      oldBands: Object.fromEntries(
        OLD_BANDS.map((band) => [
          band,
          Object.fromEntries(
            headline.map((cell) => [
              cell,
              levels(store, cell, both(eligible, inBand('ageDays', band))),
            ])
          ),
        ])
      ),
    })),
  };
}

/** Store and stratum guards on v1 search and mission start, and its v2 mission-objective cell. */
function guardsReport(stores, names) {
  const at = (select) =>
    storeGuards(
      stores.map((store, index) => ({
        name: names[index],
        baseline: select(store, 'baseline'),
        candidate: select(store, 'candidate'),
      }))
    );
  const guards = Object.fromEntries(
    ['searchR10', 'searchR5', 'searchFullR5', 'missionR5'].map((surface) => [
      surface,
      at((store, side) => store[side].recall[surface]),
    ])
  );
  guards[MISSION_OBJECTIVE_CELL] = at((store, side) =>
    scored(store, side, MISSION_OBJECTIVE_CELL, 'cells', eligible)
  );
  const failed = Object.entries(guards).flatMap(([surface, { failed: names }]) =>
    names.map((name) => `${surface}: ${name}`)
  );
  // Count only the guards with enough units to make a comparison.
  const applied = ({ stores, smallStores, smallTables }) =>
    stores.filter(({ guard }) => guard !== 'none').length +
    [smallStores, smallTables].filter(({ guard }) => guard !== 'unavailable').length;
  const guarded = Object.values(guards).reduce((total, guard) => total + applied(guard), 0);
  return { ...guards, failed, guarded };
}

const figure = (summary) =>
  summary?.candidate
    ? `${summary.baseline.mean.toFixed(4)} to ${summary.candidate.mean.toFixed(4)} over ${summary.candidate.units} units`
    : 'unavailable';

/** One line a close can quote: what failed a guard, then the two headline figures. */
function summaryLine(report) {
  const { failed, guarded } = report.guards;
  const guards = failed.length
    ? `Guards failed: ${failed.join('; ')}.`
    : guarded
      ? 'No store or stratum guard failed.'
      : 'No store or stratum had enough units to be guarded.';
  return [
    guards,
    `Search recall at top ten on the full citing text (v1 labels): ${figure(report.recall.pooled.all.searchR10)}.`,
    `Real-use cell, the citing sentence without its ids at top five (v2 labels): ${figure(report.v2.cells.maskedSentenceTop5)}.`,
  ].join(' ');
}

module.exports = { PLANNING_SPREAD, OLD_BANDS, cellsReport, guardsReport, summaryLine, detectable };
