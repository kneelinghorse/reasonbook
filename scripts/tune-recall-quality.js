#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Scores an ordered list of keyword settings on one private snapshot, against named builds.
// ABOUTME: Takes the first setting that passes the pooled checks and the store and stratum guards.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { performance } = require('perf_hooks');
const { parseArgs, promisify } = require('util');
const { buildCommit } = require('./measure-recall-quality');
const { assertOutsideConfig } = require('./recall-quality-paths');
const {
  compareWith,
  guardNames,
  pooledMissClasses,
  rules,
  stageOne,
  surfaces,
} = require('./tune-recall-quality-report');
const { captureSnapshot, readSnapshot, rowHashes } = require('./tune-recall-quality-snapshot');

const run = promisify(execFile);
const checkout = path.resolve(__dirname, '..');
const SETTINGS = {
  keywordCap: [16, 32, 64],
  keywordSelection: ['first', 'rarest'],
  poolMultiplier: [5, 10, 20],
  citationRankCap: [10, 32],
};
const usage =
  'Usage: tune-recall-quality.js --capture FILE (--registry FILE | --stores FILE) [--build REF]\n' +
  '       tune-recall-quality.js --snapshot FILE --baseline NAME=REF [--baseline NAME=REF ...]\n' +
  '         --candidate REF --candidates FILE --output FILE\n' +
  '         [--exclude-rows-of SNAPSHOT] [--apart PROJECT_ID ...] [--count-only]';

function readCandidates(file) {
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  const valid = (setting) =>
    setting &&
    Object.keys(setting).length === Object.keys(SETTINGS).length &&
    Object.entries(SETTINGS).every(([key, allowed]) => allowed.includes(setting[key]));
  if (!Array.isArray(list) || !list.length || !list.every(valid))
    throw new Error('The candidate list needs one complete keyword setting per entry');
  if (new Set(list.map((setting) => JSON.stringify(setting))).size !== list.length)
    throw new Error('The candidate list repeats a setting');
  return list;
}

/**
 * What a run names is checked before anything is built or scored. On a once-only cohort run, a
 * mistyped id found afterwards would have scored the cohort and thrown the result away. Returns
 * one distinct name per store: the guards name a store, and two projects can share a display name.
 */
function checkRun({ stores, baselines, apart }) {
  const ids = stores.map(({ projectId }) => projectId);
  if (new Set(baselines).size !== baselines.length) throw new Error('Two baselines share a name');
  if (new Set(apart).size !== apart.length || apart.some((id) => !ids.includes(id)))
    throw new Error('A store listed apart is not in the snapshot, or is listed twice');
  if (apart.length === ids.length) throw new Error('Every store is listed apart');
  return guardNames(stores);
}

const unitKind = {
  searchR10: 'search',
  searchR5: 'search',
  missionR5: 'mission',
  firstPromptR5: 'hooks',
  laterPromptR3: 'hooks',
};

/**
 * Reduce the workers' private receipts. The first candidate in the listed order that passes stage
 * 1 is taken: order decides, never the score, so a later setting cannot win by fitting the cohort.
 * The first baseline is the reference that items 2 to 4 of stage 1 are read against. Stores listed
 * apart are reported by themselves and enter no pooled figure and no guard.
 */
function evaluateCandidates(results, { names, baselines, configurations, apart = [] }) {
  if (
    !Array.isArray(results) ||
    !results.length ||
    results.length !== names.length ||
    results.some(
      (store) =>
        typeof store?.projectId !== 'string' ||
        !store.projectId ||
        !Array.isArray(store.baselines) ||
        store.baselines.length !== baselines.length ||
        !Array.isArray(store.candidates) ||
        store.candidates.length !== configurations.length ||
        [...store.baselines, ...store.candidates].some(
          (arm) => !arm || surfaces.some((surface) => !Array.isArray(arm.recall?.[surface]))
        )
    )
  )
    throw new Error('Worker measurement omitted a store, a build or a setting');
  if (new Set(results.map(({ projectId }) => projectId)).size !== results.length)
    throw new Error('Worker measurement repeated a store');
  const named = results.map((store, index) => ({ ...store, name: names[index] }));
  checkRun({ stores: named, baselines, apart });
  const stores = labelCounts(named, apart);
  // Every build must have scored as many units of each kind as the labels hold. Rows missing from
  // every arm alike would still pair, so the pairing alone cannot see them.
  for (const [index, { baselines: before, candidates: after }] of results.entries()) {
    for (const arm of [...before, ...after]) {
      if (
        surfaces.some(
          (surface) => arm.recall[surface].length !== stores[index].units[unitKind[surface]]
        )
      )
        throw new Error('Worker measurement does not hold the units its label counts state');
    }
  }
  const apartStores = named.filter(({ projectId }) => apart.includes(projectId));
  const setApart = apartStores.map(
    ({ name }) => `store ${name}: listed apart, outside every guard and pooled figure`
  );
  const reduce = (members, verdict) =>
    configurations.map((configuration, index) => {
      const against = Object.fromEntries(
        baselines.map((name, baseline) => [
          name,
          compareWith(
            members,
            members.map((store) => store.name),
            baseline,
            index
          ),
        ])
      );
      const figures = { configuration, against, missClasses: pooledMissClasses(members, index) };
      if (!verdict) return figures;
      const stage = stageOne(against, baselines[0]);
      return {
        ...figures,
        stageOne: { ...stage, unavailable: [...stage.unavailable, ...setApart] },
      };
    });
  const candidates = reduce(
    named.filter(({ projectId }) => !apart.includes(projectId)),
    true
  );
  const firstPassing = candidates.findIndex(({ stageOne }) => stageOne.result === 'pass');
  return {
    reference: baselines[0],
    stores,
    candidates,
    firstPassing: firstPassing < 0 ? null : firstPassing,
    // A store set apart decides nothing, so its figures carry no stage 1 verdict.
    ...(apartStores.length ? { apart: reduce(apartStores, false) } : {}),
  };
}

function labelCounts(stores, apart = []) {
  const kinds = ['search', 'mission', 'hooks'];
  const counted = (counts) => kinds.every((kind) => Number.isSafeInteger(counts?.[kind]));
  return stores.map(({ name, projectId, labels }) => {
    const { units, removedUnits } = labels ?? {};
    if (!counted(units) || !counted(removedUnits))
      throw new Error('Worker omitted its label counts');
    return { name, projectId, apart: apart.includes(projectId), units, removedUnits };
  });
}

async function workers(stores, scratch, inputs, signal) {
  const results = new Array(stores.length);
  const workerScript = path.join(__dirname, 'tune-recall-quality-worker.js');
  let next = 0;
  let failure;
  const work = async () => {
    while (!failure && next < stores.length) {
      const index = next++;
      const { projectId, corpus } = stores[index];
      const cwd = path.join(scratch, `store-${index}`);
      try {
        signal.throwIfAborted();
        fs.mkdirSync(cwd);
        const input = path.join(cwd, 'input.json');
        const output = path.join(cwd, 'scores.json');
        fs.writeFileSync(input, JSON.stringify({ ...inputs, store: { projectId, corpus } }), {
          mode: 0o600,
        });
        const env = {
          PATH: process.env.PATH,
          TMPDIR: cwd,
          TMP: cwd,
          TEMP: cwd,
          RBOOK_CONFIG_DIR: path.join(cwd, 'config'),
          RBOOK_MODEL_CACHE_DIR: path.join(cwd, 'models'),
          RBOOK_OFFLINE_EMBEDDINGS: '1',
          RBOOK_CHECKPOINT_SYNC: 'off',
        };
        await run(process.execPath, [workerScript, input, output], { cwd, signal, env });
        const result = JSON.parse(fs.readFileSync(output, 'utf8'));
        if (result.projectId !== projectId) throw new Error('Worker project identity differs');
        results[index] = result;
      } catch (error) {
        // Do not copy subprocess stderr or raw input from a private store into an error receipt.
        const cause = signal.aborted
          ? 'interrupted'
          : error.code === 'ENOENT'
            ? 'missing file'
            : 'no valid receipt';
        failure ??= new Error(`Tuning worker ${index + 1}: ${cause}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(stores.length, 4) }, work));
  if (failure) throw failure;
  return results;
}

async function main(argv) {
  const text = { type: 'string' };
  const { values } = parseArgs({
    args: argv,
    options: {
      capture: text,
      registry: text,
      stores: text,
      build: text,
      snapshot: text,
      baseline: { type: 'string', multiple: true },
      candidate: text,
      candidates: text,
      output: text,
      'exclude-rows-of': text,
      apart: { type: 'string', multiple: true },
      'count-only': { type: 'boolean' },
    },
  });
  const scratch = fs.mkdtempSync(path.join(assertOutsideConfig(os.tmpdir()), 'rbook-recall-tune-'));
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const started = performance.now();
  let reserved = null;
  try {
    if (values.capture) {
      if (!values.registry === !values.stores) throw new Error(usage);
      const storeFiles = values.stores && JSON.parse(fs.readFileSync(values.stores, 'utf8'));
      if (storeFiles && (!Array.isArray(storeFiles) || !storeFiles.every(path.isAbsolute)))
        throw new Error('The store list is a JSON array of absolute store file paths');
      const build = await buildCommit(checkout, values.build ?? 'HEAD', path.join(scratch, 'b'));
      const receipt = await captureSnapshot({
        file: values.capture,
        registry: values.registry && path.resolve(values.registry),
        storeFiles,
        build,
        scratch,
      });
      console.log(JSON.stringify(receipt));
      return;
    }
    const countOnly = values['count-only'] === true;
    const baselineArgs = (values.baseline ?? []).map((pair) => /^([^=]+)=(.+)$/.exec(pair));
    if (
      !values.snapshot ||
      !values.output ||
      !baselineArgs.length ||
      baselineArgs.some((match) => !match) ||
      (!countOnly && (!values.candidate || !values.candidates))
    )
      throw new Error(usage);
    const output = assertOutsideConfig(values.output);
    if (fs.existsSync(output)) throw new Error('The aggregate output already exists');
    const snapshot = readSnapshot(path.resolve(values.snapshot));
    const other =
      values['exclude-rows-of'] && readSnapshot(path.resolve(values['exclude-rows-of']));
    const configurations = countOnly ? [] : readCandidates(path.resolve(values.candidates));
    const apart = values.apart ?? [];
    const names = checkRun({
      stores: snapshot.stores,
      baselines: baselineArgs.map(([, name]) => name),
      apart,
    });
    // The output is claimed before any build or score: a folder that cannot be written is found
    // now, not after a run whose scratch is then removed.
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, '', { flag: 'wx' });
    reserved = output;
    const builds = { baselines: [] };
    const built = new Map();
    const build = async (ref) => {
      // The same commit named twice is built once.
      const commit = execFileSync(
        'git',
        ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
        { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      ).trim();
      if (!built.has(commit)) {
        const root = path.join(scratch, `build-${built.size}`);
        built.set(commit, await buildCommit(checkout, commit, root));
        abort.signal.throwIfAborted();
      }
      return built.get(commit);
    };
    for (const [, name, ref] of baselineArgs)
      builds.baselines.push({ name, ...(await build(ref)) });
    if (!countOnly) builds.candidate = await build(values.candidate);
    const inputs = { builds, configurations, countOnly };
    let excluded = null;
    if (other) {
      const hashes = rowHashes(other);
      inputs.sharedHashes = path.join(scratch, 'shared-hashes.json');
      fs.writeFileSync(inputs.sharedHashes, JSON.stringify(hashes), { mode: 0o600 });
      excluded = { descriptorSha256: other.descriptorSha256, rowHashes: hashes.length };
    }
    const stage = path.join(scratch, 'scores');
    fs.mkdirSync(stage);
    const loadAverage1m = Number(os.loadavg()[0].toFixed(2));
    const results = await workers(snapshot.stores, stage, inputs, abort.signal);
    abort.signal.throwIfAborted();
    const identify = ({ commit, buildHash }) => ({ commit, buildHash });
    const report = {
      schemaVersion: 2,
      snapshot: {
        measuredAt: snapshot.measuredAt,
        source: snapshot.source ?? 'registry',
        descriptorSha256: snapshot.descriptorSha256,
        storeSetHash: snapshot.storeSetHash,
        registered: snapshot.registered,
        measured: snapshot.stores.length,
        skipped: snapshot.skipped.length,
        // Why each store that could not be staged is missing. A listed file is named by its place.
        skippedStores: snapshot.skipped.map(({ name, reason }) => ({ name, reason })),
      },
      baselines: builds.baselines.map(({ name, ...rest }) => ({ name, ...identify(rest) })),
      ...(countOnly ? {} : { candidate: identify(builds.candidate) }),
      excluded,
      rules,
      ...(countOnly
        ? {
            stores: labelCounts(
              results.map((store, index) => ({ ...store, name: names[index] })),
              apart
            ),
          }
        : evaluateCandidates(results, {
            names,
            baselines: builds.baselines.map(({ name }) => name),
            configurations,
            apart,
          })),
      machine: { loadAverage1m, cpus: os.cpus().length },
      elapsedSeconds: Number(((performance.now() - started) / 1000).toFixed(3)),
    };
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
    reserved = null;
    console.log(
      JSON.stringify({
        elapsedSeconds: report.elapsedSeconds,
        measuredStores: report.snapshot.measured,
        ...(countOnly
          ? { searchUnits: report.stores.reduce((sum, { units }) => sum + units.search, 0) }
          : { candidates: report.candidates.length, firstPassing: report.firstPassing }),
      })
    );
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    // A run that did not finish leaves no empty report behind.
    if (reserved) fs.rmSync(reserved, { force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Recall tuning failed: ${error.message}`);
    process.exitCode = 1;
  });

module.exports = { checkRun, evaluateCandidates, readCandidates };
