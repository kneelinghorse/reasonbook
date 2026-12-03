// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Scores every natural citation unit of one private store on compiled retrieval builds.
// ABOUTME: Builds each slice once per build and keeps label and ranking details in scratch.

const fs = require('fs');
const { performance } = require('perf_hooks');
const { createSlice, sha, timeMs } = require('./retrieval-quality-fixture');
const {
  ageBand,
  eligibleRows,
  fixedLabels,
  labelHalf,
  loadBuild,
  observation,
} = require('./recall-quality-retrieval');
const { missClassNames, surfaces } = require('./tune-recall-quality-report');

const dayMs = 86_400_000;
const typedIds = (rows) => rows.map(({ type, id }) => `${type === 'learning' ? 'l' : 'd'}:${id}`);
const decisionIds = (rows) => rows.map(({ id }) => `d:${id}`);
const targetTypes = [
  ['decision', 'd:'],
  ['learning', 'l:'],
];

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

/**
 * Leave out every unit that shares a row with an already scored store: a unit goes when its citing
 * row's text, or the text of any of its positives, has a hash in `shared` (SHA-256 of a decision's
 * decision_text or a learning's content, as stored). A mission's own text is not hashed, and a
 * mission's unit is its decision targets alone, so its learning targets cannot remove it.
 * How many units went is `unitCounts` before minus `unitCounts` after, kind by kind.
 */
function withoutSharedRows(corpus, queries, shared) {
  if (!shared.size) return queries;
  const hashes = new Map([
    ...corpus.decisions.map(({ id, decision_text }) => [`d:${id}`, sha(decision_text ?? '')]),
    ...corpus.learnings.map(({ id, content }) => [`l:${id}`, sha(content ?? '')]),
  ]);
  const isShared = (typed) => shared.has(hashes.get(typed));
  const prefixOf = { decision: 'd:', learning: 'l:' };
  return queries.flatMap((query) => {
    const citing = prefixOf[query.kind];
    if (citing && isShared(`${citing}${query.rowId}`)) return [];
    const scored = query.kind === 'mission' ? targetTypes.slice(0, 1) : targetTypes;
    const dropped = scored
      .map(([, prefix]) => prefix)
      .filter((prefix) => query.positiveIds.some((id) => id.startsWith(prefix) && isShared(id)));
    if (!dropped.length) return [query];
    const positiveIds = query.positiveIds.filter((id) => !dropped.includes(id.slice(0, 2)));
    return positiveIds.length ? [{ ...query, positiveIds }] : [];
  });
}

/**
 * Every baseline is paired with the same candidate runs, so their extractors must give one set of
 * labels. They do while the sealed gate pins the parser; a build that differs is refused.
 */
function agreedLabels(labelled) {
  if (labelled.some((queries) => JSON.stringify(queries) !== JSON.stringify(labelled[0])))
    throw new Error('The baseline builds label this store differently');
  return labelled[0];
}

/** Scored units by kind: a search unit per target type; a mission or hook unit needs a decision. */
function unitCounts(queries) {
  const counts = { search: 0, mission: 0, hooks: 0 };
  for (const query of queries) {
    const decisions = query.positiveIds.some((id) => id.startsWith('d:'));
    if (query.kind === 'mission') counts.mission += Number(decisions);
    else {
      counts.search += targetTypes.filter(([, prefix]) =>
        query.positiveIds.some((id) => id.startsWith(prefix))
      ).length;
      counts.hooks += Number(decisions);
    }
  }
  return counts;
}

async function scoreBuild(source, corpus, queries, configurations) {
  const empty = () => Object.fromEntries(surfaces.map((surface) => [surface, []]));
  const runs = configurations.map((configuration) => ({
    recall: empty(),
    queryTimes: empty(),
    ...(configuration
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
      slice.fill(query);
      Date.now = () => query.cutoff;
      const half = labelHalf(corpus.projectId, query);
      const ageOf = (id) => ageBand((query.cutoff - times.get(id)) / dayMs);
      const decisions = query.positiveIds.filter((id) => id.startsWith('d:'));
      for (const [index, configuration] of configurations.entries()) {
        keywordTuning = configuration;
        const run = runs[index];
        const measure = async (surface, type, positives, invoke, extra = {}) => {
          const started = performance.now();
          const retrieved = await invoke();
          run.queryTimes[surface].push(performance.now() - started);
          const unit = {
            ...observation(JSON.stringify([query.id, type]), half, positives, retrieved, ageOf),
            ...extra,
          };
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
        for (const [type, prefix] of targetTypes) {
          const positives = query.positiveIds.filter((id) => id.startsWith(prefix));
          if (!positives.length) continue;
          // Rows of the target type that a search could return at the citing time. The guards'
          // small-table stratum reads it, so both depths carry it.
          const size = { eligibleRows: eligibleRows(slice, type) };
          const retrieved = await measure(
            'searchR10',
            type,
            positives,
            () => search(query.full, type, 10),
            size
          );
          if (run.missClasses) {
            const missed = positives
              .filter((id) => !retrieved.includes(id))
              .map((id) => Number(id.slice(2)));
            if (missed.length) diagnostics.push({ type, missed });
          }
          await measure('searchR5', type, positives, () => search(query.cite, type, 5), size);
        }
        // Classification uses this candidate's pools on this same slice. It stays outside the
        // measured top-10 query and never changes a score.
        for (const { type, missed } of diagnostics) {
          await read(() =>
            classifyMisses(source, slice, query.full, type, configuration, missed, run.missClasses)
          );
        }
        if (!decisions.length) continue;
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

async function measureStore({ store, builds, configurations, sharedHashes, countOnly }) {
  const { projectId, corpus } = store;
  const sources = builds.baselines.map(({ root }) => loadBuild(root));
  const labelled = agreedLabels(sources.map((source) => fixedLabels(corpus, source).queries));
  const shared = new Set(sharedHashes ? JSON.parse(fs.readFileSync(sharedHashes, 'utf8')) : []);
  const queries = withoutSharedRows(corpus, labelled, shared);
  const before = unitCounts(labelled);
  const units = unitCounts(queries);
  const removedUnits = Object.fromEntries(
    Object.keys(units).map((kind) => [kind, before[kind] - units[kind]])
  );
  const labels = { units, removedUnits };
  if (countOnly) return { projectId, labels };
  const baselines = [];
  for (const source of sources)
    baselines.push((await scoreBuild(source, corpus, queries, [undefined]))[0]);
  const candidates = await scoreBuild(
    loadBuild(builds.candidate.root),
    corpus,
    queries,
    configurations
  );
  return { projectId, labels, baselines, candidates };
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

module.exports = { agreedLabels, withoutSharedRows, unitCounts };
