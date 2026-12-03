// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reduces the keyword tuning workers' private observations to aggregate acceptance evidence.
// ABOUTME: Holds the store and stratum guards, which the close measurement reuses.

const { ageBands, pairScores } = require('./recall-quality-report');
const { BOOTSTRAP, interval } = require('./retrieval-quality-metrics');

const rankedSurfaces = ['searchR10', 'searchR5', 'missionR5'];
const hookSurfaces = ['firstPromptR5', 'laterPromptR3'];
const surfaces = [...rankedSurfaces, ...hookSurfaces];
const guardSurfaces = ['searchR10', 'searchR5'];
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

/**
 * The guards' thresholds (s114-m01). They were chosen after seeing sprint 113's data: a store is
 * guarded by itself from 20 units, stores under 100 units form one stratum, units whose target
 * table held under 50 eligible rows at the citing time form another, and a stratum under 20 units
 * is not guarded.
 */
const GUARD_LIMITS = Object.freeze({
  storeUnits: 20,
  smallStoreUnits: 100,
  smallTableRows: 50,
  stratumUnits: 20,
});

/**
 * One distinct name per store for the guards to print. Two projects can share a display name, so
 * a shared one gets its project id; "X (a)" can itself be another store's name, which is refused.
 * Called before anything is scored: the guards would refuse the same names only afterwards.
 */
function guardNames(stores) {
  const shared = (name) => stores.filter((store) => store.name === name).length > 1;
  const names = stores.map(({ name, projectId }) =>
    shared(name) ? `${name} (${projectId})` : name
  );
  if (new Set(names).size !== names.length)
    throw new Error('Two stores would be reported under one name');
  return names;
}

/**
 * Store and stratum guards for one surface of one paired comparison.
 *
 * Scope: on one snapshot's labelled search units, no store with 20 or more units, neither the
 * stratum of stores with fewer than 100 units nor the stratum of units whose target table held
 * fewer than 50 eligible rows at the citing time, has a paired 95% interval wholly below 0.
 *
 * What they cannot see: a store under 20 units has no guard of its own and counts only through a
 * stratum; stores of 100 or more units and tables of 50 or more rows are guarded only store by
 * store; a store passes with up to three units worse and none better, because the bootstrap's
 * upper bound is exactly 0 while more than 2.5% of resamples miss every changed unit. A stratum
 * under 20 units reads "unavailable" and does not block. There is no override here.
 *
 * `stores` is [{ name, baseline, candidate }]: each side the store's units in one order, a unit
 * being { id, positives, hits, score, eligibleRows }.
 */
function storeGuards(stores) {
  // Candidate minus baseline for each unit, stores and units in the given order: the bootstrap is
  // seeded, so the order is part of the figure.
  const paired = (members) =>
    interval(
      members.flatMap(({ baseline, candidate }) =>
        baseline.map((unit, index) => candidate[index].score - unit.score)
      )
    );
  const verdict = ({ high }) => (high < 0 ? 'fail' : 'pass');
  const names = stores.map(({ name }) => name);
  if (new Set(names).size !== names.length) throw new Error('Guarded stores need distinct names');
  for (const { baseline, candidate } of stores) {
    if (
      baseline.length !== candidate.length ||
      new Set(baseline.map(({ id }) => id)).size !== baseline.length ||
      baseline.some(
        ({ id, positives }, index) =>
          id !== candidate[index].id || positives !== candidate[index].positives
      )
    )
      throw new Error('Paired measurement unit identities or label counts differ');
    if (
      baseline.some(
        ({ eligibleRows }, index) =>
          !Number.isSafeInteger(eligibleRows) ||
          eligibleRows < 0 ||
          eligibleRows !== candidate[index].eligibleRows
      )
    )
      throw new Error('Guarded units need one eligible-row count shared by both builds');
  }

  const perStore = stores.map((store) => {
    const units = store.baseline.length;
    if (units < GUARD_LIMITS.storeUnits) return { name: store.name, units, guard: 'none' };
    const difference = paired([store]);
    return { name: store.name, units, guard: verdict(difference), paired: difference };
  });
  const stratum = (members) => {
    const units = members.reduce((sum, { baseline }) => sum + baseline.length, 0);
    if (units < GUARD_LIMITS.stratumUnits) return { units, guard: 'unavailable' };
    const difference = paired(members);
    return { units, guard: verdict(difference), paired: difference };
  };
  const small = stores.filter(({ baseline }) => baseline.length < GUARD_LIMITS.smallStoreUnits);
  const smallStores = { stores: small.length, ...stratum(small) };
  const inSmallTable = ({ eligibleRows }) => eligibleRows < GUARD_LIMITS.smallTableRows;
  const smallTables = stratum(
    stores.map(({ name, baseline, candidate }) => ({
      name,
      baseline: baseline.filter(inSmallTable),
      // The count is shared, so the baseline's flags select the same units on both sides.
      candidate: candidate.filter((_, index) => inSmallTable(baseline[index])),
    }))
  );
  const failed = [
    ...perStore.filter(({ guard }) => guard === 'fail').map(({ name }) => `store ${name}`),
    ...(smallStores.guard === 'fail' ? ['stores under 100 units'] : []),
    ...(smallTables.guard === 'fail' ? ['tables under 50 eligible rows'] : []),
  ];
  const notGuarded = [
    ...(smallStores.guard === 'unavailable' ? ['stores under 100 units'] : []),
    ...(smallTables.guard === 'unavailable' ? ['tables under 50 eligible rows'] : []),
  ];
  return { stores: perStore, smallStores, smallTables, failed, notGuarded };
}

function armUnits(stores, pick, surface, age) {
  return stores.flatMap((store) => {
    const rows = pick(store).recall?.[surface];
    if (!Array.isArray(rows)) throw new Error('Worker measurement omitted a surface');
    return rows.flatMap((row) => {
      const score = age ? row.age[age] : row;
      return score ? [{ ...score, id: JSON.stringify([store.projectId, row.id]) }] : [];
    });
  });
}

function pairedUnits(stores, baselineIndex, candidateIndex, surface, age) {
  const baseline = armUnits(stores, (store) => store.baselines[baselineIndex], surface, age);
  const candidate = armUnits(stores, (store) => store.candidates[candidateIndex], surface, age);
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

function pooledMissClasses(stores, candidateIndex) {
  const totals = Object.fromEntries(missClassNames.map((name) => [name, 0]));
  let misses = 0;
  for (const { candidates } of stores) {
    const { missClasses: counts, recall } = candidates[candidateIndex];
    if (!counts || Object.keys(counts).length !== missClassNames.length)
      throw new Error('Worker omitted the miss classes');
    for (const name of missClassNames) {
      if (!Number.isSafeInteger(counts[name]) || counts[name] < 0)
        throw new Error('Worker returned an invalid miss class count');
      totals[name] += counts[name];
    }
    misses += recall.searchR10.reduce((sum, { positives, hits }) => sum + positives - hits, 0);
  }
  if (Object.values(totals).reduce((sum, count) => sum + count, 0) !== misses)
    throw new Error('Miss classes do not reconcile with candidate misses');
  return totals;
}

function searchTiming(stores, baselineIndex, candidateIndex) {
  const summarize = (pick) => {
    const sorted = stores
      .flatMap((store) => {
        const arm = pick(store);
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
  const baseline = summarize((store) => store.baselines[baselineIndex]);
  const candidate = summarize((store) => store.candidates[candidateIndex]);
  const ratio =
    baseline.p95Ms > 0 && candidate.p95Ms !== null ? candidate.p95Ms / baseline.p95Ms : null;
  return { baseline, candidate, ratio };
}

function guardsFor(stores, names, baselineIndex, candidateIndex, surface) {
  return storeGuards(
    stores.map((store, index) => ({
      name: names[index],
      baseline: store.baselines[baselineIndex].recall[surface],
      candidate: store.candidates[candidateIndex].recall[surface],
    }))
  );
}

/** One candidate against one named baseline, on every unit of the snapshot. */
function compareWith(stores, names, baselineIndex, candidateIndex) {
  const pair = (surface, age) => pairedUnits(stores, baselineIndex, candidateIndex, surface, age);
  const pairs = Object.fromEntries(rankedSurfaces.map((surface) => [surface, pair(surface)]));
  const ages = Object.fromEntries(ageBands.map((age) => [age, pair('searchR10', age)]));
  // Neither hook imports the retriever, so a keyword setting cannot move them. The check is a
  // tripwire on that: per-unit hits and scores are compared, and no interval is drawn.
  const hook = (surface) => {
    const baseline = armUnits(stores, (store) => store.baselines[baselineIndex], surface);
    const candidate = armUnits(stores, (store) => store.candidates[candidateIndex], surface);
    const hits = (units) => units.reduce((sum, unit) => sum + unit.hits, 0);
    const same =
      baseline.length === candidate.length &&
      baseline.every(
        ({ id, hits, score }, index) =>
          id === candidate[index].id &&
          hits === candidate[index].hits &&
          score === candidate[index].score
      );
    return {
      units: baseline.length,
      baselineHits: hits(baseline),
      candidateHits: hits(candidate),
      unchanged: baseline.length === 0 ? 'unavailable' : same ? 'pass' : 'fail',
    };
  };
  return {
    recall: Object.fromEntries(Object.entries(pairs).map(([name, { summary }]) => [name, summary])),
    searchR10ByAge: Object.fromEntries(
      Object.entries(ages).map(([name, { summary }]) => [name, summary])
    ),
    searchR10Hits: compareHits(pairs.searchR10),
    searchTiming: searchTiming(stores, baselineIndex, candidateIndex),
    hooks: Object.fromEntries(hookSurfaces.map((surface) => [surface, hook(surface)])),
    guards: Object.fromEntries(
      guardSurfaces.map((surface) => [
        surface,
        guardsFor(stores, names, baselineIndex, candidateIndex, surface),
      ])
    ),
  };
}

/**
 * Stage 1 of the acceptance (s114-m01), for one candidate. `against` maps each baseline's name to
 * its comparison; items 2 to 4 are read against `reference` alone.
 *
 * 1. No store or stratum guard fails, at either depth, against any baseline.
 * 2. Pooled search recall at top ten against the reference has its interval above 0.
 * 3. Against the reference none of these is below 0 beyond its interval: pooled search recall at
 *    top five, mission recall at top five, and search recall at top ten in each age band; and the
 *    search p95 is at most 1.2 times the reference's.
 * 4. Both prompt hooks' per-unit recall equals the reference's.
 *
 * An empty measurement reads "unavailable": it cannot fail items 3 and 4, it does fail item 2,
 * and it is listed so that nobody reads an absent check as a passed one.
 */
function stageOne(against, reference) {
  const failed = [];
  const unavailable = [];
  for (const [name, comparison] of Object.entries(against)) {
    for (const surface of guardSurfaces) {
      const guards = comparison.guards[surface];
      failed.push(...guards.failed.map((what) => `${surface} guard against ${name}: ${what}`));
      unavailable.push(
        ...guards.notGuarded.map((what) => `${surface} guard against ${name}: ${what}`)
      );
    }
  }
  const release = against[reference];
  if (!release) throw new Error('The reference baseline was not measured');
  const top = release.recall.searchR10.paired;
  if (top === null) unavailable.push('search recall at top ten');
  if (!(top?.low > 0)) failed.push('search recall at top ten is not above the reference');
  const notBelow = (label, { paired }) => {
    if (paired === null) unavailable.push(label);
    else if (paired.high < 0) failed.push(`${label} is below the reference`);
  };
  notBelow('search recall at top five', release.recall.searchR5);
  notBelow('mission recall at top five', release.recall.missionR5);
  for (const age of ageBands)
    notBelow(`search recall at top ten, ${age}`, release.searchR10ByAge[age]);
  const { ratio } = release.searchTiming;
  if (ratio === null) unavailable.push('search p95');
  else if (ratio > 1.2) failed.push('search p95 is over 1.2 times the reference');
  for (const [hook, { unchanged }] of Object.entries(release.hooks)) {
    if (unchanged === 'unavailable') unavailable.push(`${hook} per-unit recall`);
    else if (unchanged === 'fail') failed.push(`${hook} per-unit recall changed`);
  }
  return { result: failed.length ? 'fail' : 'pass', failed, unavailable };
}

/** What a tuning report says about how its figures were made. */
const rules = {
  units:
    'Every labelled unit of the snapshot, both label halves. A search unit is a citing row and target type; mission and hook units are a citing row and its decision targets. Recall averages the per-unit hit fraction.',
  depths:
    'Search recall at top ten uses the full citing text and at top five the citing sentence. Mission recall at top five runs mission start on the mission text.',
  order:
    'Candidates are scored in the listed order and the first that passes stage 1 is taken. The score never reorders them.',
  stageOne:
    'No store or stratum guard fails at either depth against any baseline. Against the reference baseline, which is the first named: pooled search recall at top ten has its interval above 0; pooled search recall at top five, mission recall at top five and search recall at top ten in each age band are not below 0 beyond their intervals; the search p95 is at most 1.2 times the reference; both prompt hooks have identical per-unit recall. An empty measurement is listed as unavailable and fails nothing, except pooled top ten, which an empty measurement cannot pass.',
  guards: `A paired 95% interval wholly below 0 fails. Guarded: each store with ${GUARD_LIMITS.storeUnits} or more units; the stratum of stores under ${GUARD_LIMITS.smallStoreUnits} units; the stratum of units whose target table held under ${GUARD_LIMITS.smallTableRows} rows that were not superseded at the citing time. A stratum under ${GUARD_LIMITS.stratumUnits} units is not guarded. Not seen: a store under ${GUARD_LIMITS.storeUnits} units by itself; stores of ${GUARD_LIMITS.smallStoreUnits} or more units and tables of ${GUARD_LIMITS.smallTableRows} or more rows except store by store; up to three units worse and none better in a store of any size; a long query at top five; the hooks, the answer checks and the vector arm. The thresholds were chosen after seeing sprint 113's data. There is no override.`,
  apart:
    'A store listed apart is scored and reported by itself. It enters no pooled figure, no stratum and no stage 1 verdict, and every verdict lists it as unavailable. The guard its own block prints decides nothing.',
  snapshot:
    'For a snapshot of listed store files, "registered" counts the files listed and "measured" those that could be staged.',
  interval: BOOTSTRAP,
  timing:
    'Nearest-rank p95 of one monotonic duration per search query at top ten, measured once in this run. Each baseline is scored before the candidate, and a later setting in the list runs on warmer caches, so the ratio is a coarse bound: one setting measured 0.99 alone and 0.85 in third place. A rule that allows a second measurement takes a second run.',
  misses: 'One diagnostic class per positive absent from the candidate top ten, on every unit.',
  shared:
    'With excluded rows, a unit is left out when its citing row or one of its positives has the SHA-256 of its decision text or learning content among the excluded snapshot rows. A mission unit is its decision targets, and a mission text is not hashed. Removed units are the labelled units before that rule minus those after it, kind by kind.',
};

module.exports = {
  rules,
  GUARD_LIMITS,
  surfaces,
  guardSurfaces,
  missClassNames,
  storeGuards,
  guardNames,
  pairedUnits,
  compareWith,
  pooledMissClasses,
  searchTiming,
  stageOne,
};
