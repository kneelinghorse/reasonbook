// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reduces the keyword tuning workers' private observations to aggregate acceptance evidence.
// ABOUTME: Keeps paired recall, timing, and held-out miss guards in one place.

const { ageBands, pairScores } = require('./recall-quality-report');

const testSurfaces = ['searchR10', 'searchR5', 'missionR5', 'firstPromptR5', 'laterPromptR3'];
const missClassNames = [
  'supersededAtCutoff',
  'noKeywordOverlap',
  'outsideKeywordCap',
  'outsideCandidatePool',
  'bm25TopTenDisplaced',
  'inPoolBelowTen',
  'citationNeighborBelowTen',
  'missingSliceTarget',
];

function pairedUnits(stores, index, surface, half, age) {
  const units = (side) =>
    stores.flatMap(({ projectId, baseline, candidates }) => {
      const rows = (side === 'baseline' ? baseline : candidates[index]).recall?.[surface];
      if (!Array.isArray(rows) || rows.some((row) => row.half !== half))
        throw new Error('Worker measurement omitted a surface or scored the wrong half');
      return rows.flatMap((row) => {
        const score = age ? row.age[age] : row;
        return score ? [{ ...score, id: JSON.stringify([projectId, row.id]) }] : [];
      });
    });
  const baseline = units('baseline');
  const candidate = units('candidate');
  return { baseline, candidate, summary: pairScores(baseline, candidate) };
}

function compareHits({ baseline, candidate }) {
  const totals = {
    positives: 0,
    foundByBoth: 0,
    rescuedByCandidate: 0,
    lostByCandidate: 0,
    missedByBoth: 0,
  };
  for (const [index, before] of baseline.entries()) {
    const after = candidate[index];
    for (const unit of [before, after]) {
      if (
        !Array.isArray(unit.found) ||
        unit.found.length !== unit.positives ||
        unit.found.some((hit) => typeof hit !== 'boolean') ||
        unit.found.filter(Boolean).length !== unit.hits
      )
        throw new Error('Worker measurement has inconsistent paired hit flags');
    }
    totals.positives += before.positives;
    for (const [label, found] of before.found.entries()) {
      const stillFound = after.found[label];
      if (found && stillFound) totals.foundByBoth++;
      else if (stillFound) totals.rescuedByCandidate++;
      else if (found) totals.lostByCandidate++;
      else totals.missedByBoth++;
    }
  }
  return totals;
}

function pooledMissClasses(stores, misses) {
  const totals = Object.fromEntries(missClassNames.map((name) => [name, 0]));
  for (const { candidates } of stores) {
    const counts = candidates[0].missClasses;
    if (!counts || Object.keys(counts).length !== missClassNames.length)
      throw new Error('Worker omitted held-out miss classes');
    for (const name of missClassNames) {
      if (!Number.isSafeInteger(counts[name]) || counts[name] < 0)
        throw new Error('Worker returned an invalid held-out miss class count');
      totals[name] += counts[name];
    }
  }
  if (Object.values(totals).reduce((sum, count) => sum + count, 0) !== misses)
    throw new Error('Held-out miss classes do not reconcile with candidate misses');
  return totals;
}

function searchTiming(stores, index) {
  const summarize = (side) => {
    const sorted = stores
      .flatMap(({ baseline, candidates }) => {
        const arm = side === 'baseline' ? baseline : candidates[index];
        const elapsed = arm.queryTimes?.searchR10;
        if (
          !Array.isArray(elapsed) ||
          elapsed.length !== arm.recall.searchR10.length ||
          elapsed.some((sample) => !Number.isFinite(sample) || sample < 0)
        )
          throw new Error('Worker search timing must include one finite sample per R@10 unit');
        return elapsed;
      })
      .sort((a, b) => a - b);
    const p95Ms = sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null;
    return { samples: sorted.length, p95Ms };
  };
  const baseline = summarize('baseline');
  const candidate = summarize('candidate');
  const ratio =
    baseline.p95Ms > 0 && candidate.p95Ms !== null ? candidate.p95Ms / baseline.p95Ms : null;
  return { baseline, candidate, ratio };
}

function heldOut(stores) {
  const pairs = Object.fromEntries(
    testSurfaces.map((surface) => [surface, pairedUnits(stores, 0, surface, 'test')])
  );
  const ages = Object.fromEntries(
    ageBands.map((age) => [age, pairedUnits(stores, 0, 'searchR10', 'test', age)])
  );
  const hits = compareHits(pairs.searchR10);
  const timing = searchTiming(stores, 0);
  const guard = (available, pass) => (available ? (pass ? 'pass' : 'fail') : 'unavailable');
  const recallGuard = ({ summary: { paired } }, strict = false) =>
    guard(paired !== null, strict ? paired?.low > 0 : paired?.high >= 0);
  const sameHookScores = ({ baseline, candidate }) =>
    guard(
      baseline.length > 0,
      baseline.every(
        ({ hits, score }, index) =>
          hits === candidate[index].hits && score === candidate[index].score
      )
    );
  const guards = {
    searchR10: recallGuard(pairs.searchR10, true),
    searchR5: recallGuard(pairs.searchR5),
    missionR5: recallGuard(pairs.missionR5),
    age30To90Days: recallGuard(ages['30To90Days']),
    ageOver90Days: recallGuard(ages.over90Days),
    firstPromptR5: sameHookScores(pairs.firstPromptR5),
    laterPromptR3: sameHookScores(pairs.laterPromptR3),
    searchP95: guard(timing.ratio !== null, timing.ratio <= 1.2),
  };
  return {
    recall: Object.fromEntries(Object.entries(pairs).map(([name, pair]) => [name, pair.summary])),
    searchR10ByAge: Object.fromEntries(
      Object.entries(ages).map(([name, pair]) => [name, pair.summary])
    ),
    searchR10Hits: {
      ...hits,
      age: Object.fromEntries(
        Object.entries(ages).map(([name, pair]) => [name, compareHits(pair)])
      ),
    },
    missClasses: pooledMissClasses(stores, hits.lostByCandidate + hits.missedByBoth),
    searchTiming: timing,
    guards,
  };
}

module.exports = { pairedUnits, searchTiming, heldOut, missClassNames };
