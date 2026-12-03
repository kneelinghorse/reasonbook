// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Runs built Reasonbook retrieval on isolated historical slices with fixed citation labels.
// ABOUTME: Unit keys and scores stay in scratch until the paired report reduces them to aggregates.

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { createSlice, sha, timeMs } = require('./retrieval-quality-fixture');
const { buildLabels } = require('./build-retrieval-labels');
const { ageBands, surfaces } = require('./recall-quality-report');
const { measureAnswers } = require('./recall-quality-answers');
const { measureCells, replayCaveats } = require('./recall-quality-cells');
const { untilCutoff, v2Labels } = require('./recall-quality-labels');

const typedIds = (rows) => rows.map(({ type, id }) => `${type === 'learning' ? 'l' : 'd'}:${id}`);
const decisionIds = (rows) => rows.map(({ id }) => `d:${id}`);
const dayMs = 86_400_000;
let stage = 'setup';

function labelHalf(projectId, query) {
  const bit = parseInt(sha(JSON.stringify([projectId, query.kind, query.rowId]))[0], 16) & 1;
  return bit ? 'test' : 'tune';
}

function ageBand(days) {
  if (!(days > 0)) throw new Error('Label target has no known prior age');
  return ageBands[days < 1 ? 0 : days < 30 ? 1 : days < 91 ? 2 : 3];
}

function fixedLabels(corpus, source) {
  const extractor = source.moduleAt('tools/rbook/record-link-extractor');
  const { citationCandidates } = source.moduleAt('tools/rbook/decision-citations');
  const unknownTargets = new Map();
  const classified = new Set();
  const unknownTargetUnits = { decision: 0, learning: 0 };
  const queryKey = ({ kind, id }) => JSON.stringify([kind, id]);
  const labels = buildLabels(corpus, {
    ...extractor,
    extractRecordLinkCandidates(fields, citing, inventory, projectId) {
      const found = extractor.extractRecordLinkCandidates(fields, citing, inventory, projectId);
      // The sealed builder extracts once over all fields, then again over individual
      // sentences for query text. Only the full-field call decides eligibility.
      const key = queryKey(citing);
      if (!classified.has(key)) {
        classified.add(key);
        if (found.discarded.unknownTime > 0) {
          const blocked = new Set();
          for (const { prefix, id } of fields.flatMap(citationCandidates)) {
            if (prefix !== 'd' && prefix !== 'l' && prefix !== null) continue;
            const rows = inventory.filter((row) => row.id === id);
            const kind = prefix === 'd' ? 'decision' : prefix === 'l' ? 'learning' : null;
            if (kind) {
              const row = rows.find((row) => row.kind === kind);
              if (
                row &&
                (row.project_id == null || row.project_id === projectId) &&
                !Number.isFinite(timeMs(row.created_at))
              )
                blocked.add(kind);
            } else if (rows.some((row) => !Number.isFinite(timeMs(row.created_at)))) {
              for (const row of rows) {
                if (
                  (row.kind === 'decision' || row.kind === 'learning') &&
                  (row.project_id == null || row.project_id === projectId)
                )
                  blocked.add(row.kind);
              }
            }
          }
          if (citing.kind === 'mission') blocked.delete('learning');
          if (blocked.size) {
            for (const kind of blocked) unknownTargetUnits[kind]++;
            unknownTargets.set(key, blocked);
          }
        }
      }
      return found;
    },
  });
  // A mission start time can give an unknown creation time a cutoff. The live report
  // still excludes such a citing row while keeping unknown targets in the collision inventory.
  const missionOrdinals = new Map(corpus.missions.map(({ id }, index) => [id, index + 1]));
  const unknownMissions = new Set(
    corpus.missions
      .filter(
        (row) => !Number.isFinite(timeMs(row.created_at)) && Number.isFinite(timeMs(row.started_at))
      )
      .map(({ id }) => id)
  );
  const queries = labels.queries.flatMap((query) => {
    const { kind, rowId } = query;
    if (kind === 'mission' && unknownMissions.has(rowId)) return [];
    const id = kind === 'mission' ? missionOrdinals.get(rowId) : rowId;
    const blocked = unknownTargets.get(queryKey({ kind, id }));
    if (!blocked) return [query];
    const positiveIds = query.positiveIds.filter(
      (typed) => !blocked.has(typed.startsWith('d:') ? 'decision' : 'learning')
    );
    return positiveIds.length ? [{ ...query, positiveIds }] : [];
  });
  return {
    ...labels,
    queries,
    unknownSourceTimes: labels.unknownSourceTimes + unknownMissions.size,
    unknownTargetQueries: unknownTargets.size,
    unknownTargetUnits,
  };
}

function loadBuild(root) {
  const moduleAt = (name) => require(path.join(root, 'dist', name));
  const retrieval = moduleAt('tools/rbook/fts5-retriever');
  // Do not initialize an optional model or score a keyword fallback as hybrid.
  retrieval.HybridRetriever.prototype.embedQuery = async () => null;
  return {
    ...retrieval,
    ...moduleAt('tools/rbook/client'),
    ...moduleAt('tools/rbook/schema'),
    ...moduleAt('tools/rbook/schema-migrations'),
    ...moduleAt('tools/rbook/tool-call-context'),
    ...moduleAt('tools/rbook/relevance-surfacing'),
    ...moduleAt('tools/rbook/first-prompt-recall'),
    ...moduleAt('cli/later-prompt-recall'),
    moduleAt,
  };
}

function observation(id, half, positives, retrieved, ageOf, reciprocal = false) {
  const scoreFor = (labels) => {
    const hits = labels.filter((key) => retrieved.includes(key)).length;
    const rank = retrieved.findIndex((key) => labels.includes(key)) + 1;
    return {
      id,
      positives: labels.length,
      hits,
      score: reciprocal ? (rank ? 1 / rank : 0) : hits / labels.length,
    };
  };
  const byAge = {};
  for (const positive of positives) (byAge[ageOf(positive)] ??= []).push(positive);
  return {
    ...scoreFor(positives),
    half,
    age: Object.fromEntries(Object.entries(byAge).map(([age, labels]) => [age, scoreFor(labels)])),
  };
}

/** Rows of the target type a default search could return from a filled slice: the guards' size. */
function eligibleRows(slice, type) {
  const table = type === 'decision' ? 'strategic_decisions' : 'learnings';
  return slice.db
    .prepare(`SELECT COUNT(*) FROM ${table} WHERE status IS NULL OR status <> 'superseded'`)
    .pluck()
    .get();
}

async function measureRetrieval(source, corpus, labels, shard = { index: 0, count: 1 }) {
  const recall = Object.fromEntries(surfaces.map((key) => [key, []]));
  const queryTimes = Object.fromEntries(surfaces.map((key) => [key, []]));
  const times = new Map([
    ...corpus.decisions.map((row) => [`d:${row.id}`, timeMs(row.created_at)]),
    ...corpus.learnings.map((row) => [`l:${row.id}`, timeMs(row.created_at)]),
  ]);
  const missions = new Map(corpus.missions.map((row) => [row.id, row]));
  const timed = async (surface, fn) => {
    const start = performance.now();
    const value = await fn();
    queryTimes[surface].push(performance.now() - start);
    return value;
  };
  const now = Date.now;
  const slice = await createSlice(source, corpus, true);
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
    for (const [order, query] of labels.queries.entries()) {
      // A shard scores every count-th query. `order` lets the driver merge shards back into the
      // unsharded sequence, which the seeded bootstrap's figures depend on.
      if (order % shard.count !== shard.index) continue;
      slice.fill(query);
      Date.now = () => query.cutoff;
      const half = labelHalf(corpus.projectId, query);
      const ageOf = (id) => ageBand((query.cutoff - times.get(id)) / dayMs);
      const add = (surface, type, positives, retrieved, reciprocal) =>
        recall[surface].push({
          ...observation(
            JSON.stringify([query.id, type]),
            half,
            positives,
            retrieved,
            ageOf,
            reciprocal
          ),
          order,
          ...(surface.startsWith('search') ? { eligibleRows: eligibleRows(slice, type) } : {}),
        });
      const decisions = query.positiveIds.filter((id) => id.startsWith('d:'));
      if (query.kind === 'mission') {
        if (decisions.length) {
          const { objective, success_criteria } = missions.get(query.rowId);
          const queryText = source.buildMissionSearchText(objective, success_criteria);
          const results = await timed('missionR5', () =>
            read(() => source.findRelevantDecisions(slice.client, queryText))
          );
          add('missionR5', 'decision', decisions, decisionIds(results).slice(0, 5));
        }
        continue;
      }
      for (const [type, prefix] of [
        ['decision', 'd:'],
        ['learning', 'l:'],
      ]) {
        const positives = query.positiveIds.filter((id) => id.startsWith(prefix));
        if (!positives.length) continue;
        const full = await timed('searchR10', () => search(query.full, type, 10));
        const cite = await timed('searchR5', () => search(query.cite, type, 5));
        add('searchR10', type, positives, full);
        queryTimes.searchMrr10.push(queryTimes.searchR10.at(-1));
        add('searchMrr10', type, positives, full, true);
        add('searchR5', type, positives, cite);
      }
      if (!decisions.length) continue;
      const options = { nowMs: query.cutoff, deadlineAtMs: query.cutoff + 60_000 };
      const first = await timed('firstPromptR5', () =>
        source.recallFirstPrompt(slice.dbPath, query.cite, options)
      );
      if (!first.available) throw new Error('First-prompt slice read failed');
      add('firstPromptR5', 'decision', decisions, decisionIds(first.items));
      if (source.skipLaterPrompt(query.cite)) {
        add('laterPromptR3', 'decision', decisions, []);
      } else {
        const later = await timed('laterPromptR3', () =>
          source.recallLaterPrompt(slice.dbPath, query.cite, [], options)
        );
        if (!later.available) throw new Error('Later-prompt slice read failed');
        add('laterPromptR3', 'decision', decisions, decisionIds(later.items));
      }
      Date.now = now;
    }
  } finally {
    Date.now = now;
    slice.close();
  }
  return { recall, queryTimes };
}

function measureHookDeadline(build, file, prompts) {
  const results = { firstPrompt: [], laterPrompt: [] };
  if (!prompts.first.length && !prompts.later.length) return results;
  const root = path.resolve(file, '../../..');
  const { invoke } = require(path.join(build.root, 'scripts/measure-m05-hook-latency'));
  const { targetForStore } = require(path.join(build.root, 'dist/tools/rbook/local-telemetry'));
  const target = targetForStore(file);
  if (!target) throw new Error('Hook latency fixture has no project identity');
  const entry = path.join(build.root, 'dist/bin.js');
  const profile = path.join(__dirname, 'recall-quality-hook-profile.js');
  const observed = path.join(root, 'hook-query.json');
  const env = {
    ...process.env,
    RBOOK_CONFIG_DIR: root + '-config',
    RBOOK_AMBIENT: 'on',
    CLAUDE_PROJECT_DIR: root,
    NODE_OPTIONS: `--require ${JSON.stringify(profile)}`,
    RBOOK_MEASUREMENT_HOOK_SAMPLE: observed,
  };
  const sample = (session, prompt, expectedRecords) => {
    fs.rmSync(observed, { force: true });
    const result = invoke(root, env, session, prompt, target, entry);
    const queries = fs.existsSync(observed) ? JSON.parse(fs.readFileSync(observed, 'utf8')) : [];
    const expired = result.failOpen === 'deadline' || queries.some(({ deadline }) => deadline);
    if (
      result.exit !== 0 ||
      result.spawnError ||
      result.records !== expectedRecords ||
      !fs.existsSync(observed) ||
      queries.length > 1 ||
      (!expired && (!result.telemetryOk || result.failOpen))
    )
      throw new Error(
        `HOOK_SAMPLE exit=${result.exit} seen=${result.records}/${expectedRecords} profile=${fs.existsSync(observed)} queries=${queries.length} telemetry=${result.telemetryOk} failOpen=${result.failOpen ?? 'none'}`
      );
    return { wallMs: result.wallMs, deadline: expired, queryMs: queries[0]?.queryMs ?? null };
  };
  for (const [index, prompt] of prompts.first.entries()) {
    results.firstPrompt.push(sample(`recall-first-${index}`, prompt, 1));
  }
  for (const [index, prompt] of prompts.later.entries()) {
    const session = `recall-later-${index}`;
    if (sample(session, 'the', 1).deadline) throw new Error('Later-prompt bootstrap timed out');
    results.laterPrompt.push(sample(session, prompt, 2));
  }
  return results;
}

async function measureStore(input) {
  const {
    store,
    builds,
    measuredAt,
    hookSamples,
    cutoff,
    clock,
    shard = { index: 0, count: 1 },
  } = input;
  const sources = Object.fromEntries(
    Object.entries(builds).map(([side, build]) => [side, loadBuild(build.root)])
  );
  const corpus = untilCutoff(store.corpus, cutoff ? Date.parse(cutoff) : NaN);
  const labels = fixedLabels(corpus, sources.baseline);
  const v2 = v2Labels(corpus, sources.baseline, labels, fixedLabels);
  // The answer checks read the store as staged, so a cut-off does not cut what they are given.
  const staged = cutoff ? fixedLabels(store.corpus, sources.baseline) : labels;
  // The close clock is the driver's: the measurement time, or the cut-off of a reproduction.
  const clockMs = Date.parse(clock);
  const { citationCandidates } = sources.baseline.moduleAt('tools/rbook/decision-citations');
  const promptTexts = labels.queries
    .filter(
      (query) => query.kind !== 'mission' && query.positiveIds.some((id) => id.startsWith('d:'))
    )
    .map((query) => query.cite);
  const prompts = {
    first: promptTexts.slice(0, hookSamples),
    later: promptTexts
      .filter((query) => !sources.baseline.skipLaterPrompt(query))
      .slice(0, hookSamples),
  };
  const results = {
    projectId: store.projectId,
    labels: {
      queries: labels.queries.length,
      unknownSourceTimes: labels.unknownSourceTimes,
      unknownTargetQueries: labels.unknownTargetQueries,
      unknownTargetUnits: labels.unknownTargetUnits,
    },
    v2: {
      rule: v2.rule,
      counts: v2.counts,
      replayCaveats: replayCaveats(corpus, v2.queries, citationCandidates, labels.queries),
    },
  };
  for (const [side, build] of Object.entries(builds)) {
    const source = sources[side];
    stage = `${side}-ranking`;
    const retrieval = await measureRetrieval(source, corpus, labels, shard);
    stage = `${side}-cells`;
    const cells = await measureCells(source, corpus, v2.queries, { clockMs, shard });
    results[side] = { ...retrieval, cells, hookTimes: null, answers: null };
    // The answer checks and the hook timing read the whole store once, in the first shard.
    if (shard.index !== 0) continue;
    const file = path.join(process.cwd(), side, 'rbook/db/rbook.sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(store.file, file);
    fs.chmodSync(file, 0o600);
    stage = `${side}-answers`;
    results[side].answers = await measureAnswers(source, file, store.corpus, staged, measuredAt);
    stage = `${side}-hook-timing`;
    const timingFile = path.join(process.cwd(), side + '-timing', 'rbook/db/rbook.sqlite');
    fs.mkdirSync(path.dirname(timingFile), { recursive: true });
    fs.copyFileSync(store.file, timingFile);
    fs.chmodSync(timingFile, 0o600);
    results[side].hookTimes = measureHookDeadline(build, timingFile, prompts);
  }
  return results;
}

if (require.main === module) {
  const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  measureStore(input)
    .then((result) => {
      fs.writeFileSync(process.argv[3], JSON.stringify(result), { mode: 0o600 });
    })
    .catch((error) => {
      // Lower-level errors can contain text from a private store.
      const hook = /^HOOK_SAMPLE [A-Za-z0-9= /-]+$/.test(error.message)
        ? ` (${error.message})`
        : '';
      console.error(`Recall worker failed at ${stage}${hook}.`);
      process.exitCode = 1;
    });
}

module.exports = { ageBand, eligibleRows, fixedLabels, labelHalf, loadBuild, observation };
