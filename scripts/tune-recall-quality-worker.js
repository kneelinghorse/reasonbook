// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Scores one half of one private store's natural citation units on compiled retrieval.
// ABOUTME: Builds each slice once per build and keeps label and ranking details in scratch.

const fs = require('fs');
const { performance } = require('perf_hooks');
const { createSlice, timeMs } = require('./retrieval-quality-fixture');
const {
  ageBand,
  fixedLabels,
  labelHalf,
  loadBuild,
  observation,
} = require('./recall-quality-retrieval');
const { missClassNames } = require('./tune-recall-quality-report');

const dayMs = 86_400_000;
const typedIds = (rows) => rows.map(({ type, id }) => `${type === 'learning' ? 'l' : 'd'}:${id}`);
const decisionIds = (rows) => rows.map(({ id }) => `d:${id}`);
const checkedSurfaces = ['searchR5', 'missionR5', 'firstPromptR5', 'laterPromptR3'];
function classifyMisses(source, slice, text, type, tuning, ids, counts) {
  const base = type === 'decision' ? 'strategic_decisions' : 'learnings';
  const status = slice.db.prepare(`SELECT status FROM ${base} WHERE id = ?`);
  const eligible = [];
  for (const id of ids) {
    const row = status.get(id);
    if (!row) counts.missingSliceTarget++;
    else if (row.status === 'superseded') counts.supersededAtCutoff++;
    else eligible.push(id);
  }
  if (!eligible.length) return;

  const retriever = new source.HybridRetriever(slice.client);
  const pool = retriever.fts5CandidatesForType(
    type,
    text,
    10 * tuning.poolMultiplier,
    undefined,
    tuning
  );
  const ranks = new Map(pool.map(({ id }, index) => [Number(id), index + 1]));
  const outside = [];
  for (const id of eligible) {
    const rank = ranks.get(id);
    if (rank === undefined) outside.push(id);
    else if (rank <= 10) counts.bm25TopTenDisplaced++;
    else counts.inPoolBelowTen++;
  }
  if (!outside.length) return;

  const { citationNeighbors } = source.moduleAt('tools/rbook/citation-neighbors');
  const citations = citationNeighbors(
    slice.client,
    type,
    pool.map(({ id }) => Number(id))
  );
  if (!citations.available) throw new Error('The candidate citation pool cannot be diagnosed');
  const unresolved = outside.filter((id) => !citations.neighbors.has(id));
  counts.citationNeighborBelowTen += outside.length - unresolved.length;
  if (!unresolved.length) return;

  const wholeTable = slice.db.prepare(`SELECT COUNT(*) AS total FROM ${base}`).get().total;
  const matches = (settings) =>
    new Set(
      retriever
        .fts5CandidatesForType(type, text, wholeTable, undefined, settings)
        .map(({ id }) => Number(id))
    );
  const ranked = matches(tuning);
  const { extractKeywords } = source.moduleAt('tools/rbook/supersession-detection');
  const allTerms = extractKeywords(text).length;
  const uncapped =
    allTerms > tuning.keywordCap
      ? matches({ keywordCap: allTerms, keywordSelection: 'first' })
      : ranked;
  for (const id of unresolved) {
    if (ranked.has(id)) counts.outsideCandidatePool++;
    else if (uncapped.has(id)) counts.outsideKeywordCap++;
    else counts.noKeywordOverlap++;
  }
}

async function scoreBuild(source, corpus, queries, half, configurations) {
  const checking = half === 'test';
  const surfaces = checking ? ['searchR10', ...checkedSurfaces] : ['searchR10'];
  const empty = () => Object.fromEntries(surfaces.map((surface) => [surface, []]));
  const runs = configurations.map((configuration) => ({
    recall: empty(),
    queryTimes: empty(),
    ...(checking && configuration
      ? { missClasses: Object.fromEntries(missClassNames.map((name) => [name, 0])) }
      : {}),
  }));
  const times = new Map([
    ...corpus.decisions.map(({ id, created_at }) => [`d:${id}`, timeMs(created_at)]),
    ...corpus.learnings.map(({ id, created_at }) => [`l:${id}`, timeMs(created_at)]),
  ]);
  const missions = new Map(corpus.missions.map((row) => [row.id, row]));
  const slice = await createSlice(source, corpus, true);
  const originalNow = Date.now;
  const retrieval = source.HybridRetriever.prototype;
  const originalSearch = retrieval.search;
  let keywordTuning;
  if (configurations.some(Boolean)) {
    // Mission start creates its own retriever. Apply the same trial options when it searches,
    // leaving mission start and both hook implementations in their compiled builds unchanged.
    retrieval.search = function (query, options) {
      return originalSearch.call(this, query, { ...options, keywordTuning });
    };
  }
  const read = async (fn) => (await source.captureToolCall('read', fn)).value;
  const search = async (text, type, limit) =>
    typedIds(
      await read(() =>
        new source.HybridRetriever(slice.client).search(text, {
          types: [type],
          limit,
          citationRecall: true,
          expandGraph: true,
        })
      )
    );
  try {
    for (const query of queries) {
      if (!checking && query.kind === 'mission') continue;
      slice.fill(query);
      Date.now = () => query.cutoff;
      const ageOf = (id) => ageBand((query.cutoff - times.get(id)) / dayMs);
      const decisions = query.positiveIds.filter((id) => id.startsWith('d:'));
      for (const [index, configuration] of configurations.entries()) {
        keywordTuning = configuration;
        const run = runs[index];
        const measure = async (surface, type, positives, invoke) => {
          const started = performance.now();
          const retrieved = await invoke();
          run.queryTimes[surface].push(performance.now() - started);
          const unit = observation(
            JSON.stringify([query.id, type]),
            half,
            positives,
            retrieved,
            ageOf
          );
          if (surface === 'searchR10') {
            const retrievedSet = new Set(retrieved);
            const found = (labels) => labels.map((id) => retrievedSet.has(id));
            unit.found = found(positives);
            for (const [band, bucket] of Object.entries(unit.age)) {
              bucket.found = found(positives.filter((id) => ageOf(id) === band));
            }
          }
          run.recall[surface].push(unit);
          return retrieved;
        };
        if (query.kind === 'mission') {
          if (decisions.length) {
            const { objective, success_criteria } = missions.get(query.rowId);
            const missionText = source.buildMissionSearchText(objective, success_criteria);
            await measure('missionR5', 'decision', decisions, async () =>
              decisionIds(
                await read(() => source.findRelevantDecisions(slice.client, missionText))
              ).slice(0, 5)
            );
          }
          continue;
        }
        const diagnostics = [];
        for (const [type, prefix] of [
          ['decision', 'd:'],
          ['learning', 'l:'],
        ]) {
          const positives = query.positiveIds.filter((id) => id.startsWith(prefix));
          if (!positives.length) continue;
          const retrieved = await measure('searchR10', type, positives, () =>
            search(query.full, type, 10)
          );
          if (run.missClasses) {
            const missed = positives
              .filter((id) => !retrieved.includes(id))
              .map((id) => Number(id.slice(2)));
            if (missed.length) diagnostics.push({ type, missed });
          }
          if (checking)
            await measure('searchR5', type, positives, () => search(query.cite, type, 5));
        }
        // Classification uses the selected arm's pools on this same slice. It stays
        // outside the measured top-10 query and never changes the score or selection.
        for (const { type, missed } of diagnostics) {
          await read(() =>
            classifyMisses(source, slice, query.full, type, configuration, missed, run.missClasses)
          );
        }
        if (!checking || !decisions.length) continue;
        const options = { nowMs: query.cutoff, deadlineAtMs: query.cutoff + 60_000 };
        await measure('firstPromptR5', 'decision', decisions, () => {
          const first = source.recallFirstPrompt(slice.dbPath, query.cite, options);
          if (!first.available) throw new Error('First prompt cannot read the slice');
          return decisionIds(first.items).slice(0, 5);
        });
        await measure('laterPromptR3', 'decision', decisions, () => {
          if (source.skipLaterPrompt(query.cite)) return [];
          const later = source.recallLaterPrompt(slice.dbPath, query.cite, [], options);
          if (!later.available) throw new Error('Later prompt cannot read the slice');
          return decisionIds(later.items).slice(0, 3);
        });
      }
    }
  } finally {
    retrieval.search = originalSearch;
    Date.now = originalNow;
    slice.close();
  }
  return runs;
}

async function measureStore({ store, builds, half, configurations }) {
  const { projectId, corpus } = store;
  const baselineSource = loadBuild(builds.baseline.root);
  const { queries } = fixedLabels(corpus, baselineSource);
  const selected = queries.filter((query) => labelHalf(projectId, query) === half);
  const [baseline] = await scoreBuild(baselineSource, corpus, selected, half, [undefined]);
  const candidates = await scoreBuild(
    loadBuild(builds.candidate.root),
    corpus,
    selected,
    half,
    configurations
  );
  return { projectId, baseline, candidates };
}

if (require.main === module) {
  Promise.resolve()
    .then(() => measureStore(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))))
    .then((result) => fs.writeFileSync(process.argv[3], JSON.stringify(result), { mode: 0o600 }))
    .catch(() => {
      // SQLite or the underlying build can include store details in an exception.
      console.error('Recall tuning worker could not score the selected cohort.');
      process.exitCode = 1;
    });
}
