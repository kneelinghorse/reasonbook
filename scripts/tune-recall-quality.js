#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Runs Sprint 113's pre-registered keyword tuning experiment on one private snapshot.
// ABOUTME: Selects on the tune half, evaluates one held-out setting, and publishes aggregates only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { performance } = require('perf_hooks');
const { parseArgs, promisify } = require('util');
const { buildCommit } = require('./measure-recall-quality');
const { assertOutsideConfig } = require('./recall-quality-paths');
const { heldOut, pairedUnits, searchTiming } = require('./tune-recall-quality-report');
const { sha } = require('./retrieval-quality-fixture');
const { BOOTSTRAP } = require('./retrieval-quality-metrics');

const run = promisify(execFile);

function initialSettings() {
  return [16, 32, 64].flatMap((keywordCap) =>
    ['first', 'rarest'].flatMap((keywordSelection) =>
      [5, 10, 20].map((poolMultiplier) => ({
        keywordCap,
        keywordSelection,
        poolMultiplier,
        citationRankCap: 32,
      }))
    )
  );
}

// Comparing the integer fractions avoids breaking mathematical ties when the same terms
// add to different doubles. Bootstrap summaries still report the ordinary numeric means.
function exactRecall(units) {
  let numerator = 0n;
  let denominator = 1n;
  for (const { hits, positives } of units) {
    if (
      !Number.isSafeInteger(hits) ||
      !Number.isSafeInteger(positives) ||
      positives <= 0 ||
      hits < 0 ||
      hits > positives
    )
      throw new Error('Worker measurement has invalid tune counts');
    const labels = BigInt(positives);
    numerator = numerator * labels + BigInt(hits) * denominator;
    denominator *= labels;
  }
  return { numerator, denominator: denominator * BigInt(units.length) };
}

function tuneWinner(evaluations) {
  if (evaluations.some(({ searchR10 }) => searchR10.candidate === null))
    throw new Error('Tune half has no paired search R@10 observations');
  const byScore = (a, b) => {
    const before = a.configuration;
    const after = b.configuration;
    const delta = b.exact.numerator * a.exact.denominator - a.exact.numerator * b.exact.denominator;
    return (
      Number(delta > 0n) - Number(delta < 0n) ||
      before.keywordCap - after.keywordCap ||
      before.poolMultiplier - after.poolMultiplier ||
      after.citationRankCap - before.citationRankCap ||
      Number(before.keywordSelection !== 'first') - Number(after.keywordSelection !== 'first')
    );
  };
  return [...evaluations].sort(byScore)[0].configuration;
}

async function evaluateGrid(evaluate) {
  let projectIds;
  let tuneCohort;
  const stage = async (half, configurations) => {
    const stores = await evaluate(half, configurations);
    if (
      !Array.isArray(stores) ||
      !stores.length ||
      stores.some(
        ({ projectId, baseline, candidates }) =>
          typeof projectId !== 'string' ||
          !projectId ||
          !Array.isArray(baseline?.recall?.searchR10) ||
          !Array.isArray(candidates) ||
          candidates.length !== configurations.length ||
          candidates.some((arm) => !arm)
      )
    )
      throw new Error('Worker stage omitted a store or setting');
    const ids = stores.map(({ projectId }) => projectId);
    if (
      new Set(ids).size !== ids.length ||
      (projectIds && JSON.stringify(ids) !== JSON.stringify(projectIds))
    )
      throw new Error('Worker measurement store cohort changed between stages');
    projectIds ??= ids;
    const cohort = new Map(
      stores.flatMap(({ projectId, baseline }) =>
        baseline.recall.searchR10.map(({ id, positives }) => [
          JSON.stringify([projectId, id]),
          positives,
        ])
      )
    );
    if (half === 'tune') {
      if (tuneCohort && JSON.stringify([...cohort]) !== JSON.stringify([...tuneCohort]))
        throw new Error('Worker measurement tune cohort changed before the citation round');
      tuneCohort ??= cohort;
    } else if ([...cohort.keys()].some((id) => tuneCohort.has(id))) {
      throw new Error('Worker measurement repeated a tune identity on the test half');
    }
    return stores;
  };
  const tune = async (configurations) => {
    const stores = await stage('tune', configurations);
    return configurations.map((configuration, index) => {
      const { summary, candidate } = pairedUnits(stores, index, 'searchR10', 'tune');
      return {
        configuration,
        searchR10: summary,
        searchTiming: searchTiming(stores, index),
        exact: exactRecall(candidate),
      };
    });
  };

  const initial = await tune(initialSettings());
  const initialWinner = tuneWinner(initial);
  const citationCaps = await tune([initialWinner, { ...initialWinner, citationRankCap: 10 }]);
  const tuneEvaluations = [...initial, ...citationCaps];
  const selected = tuneWinner(tuneEvaluations);
  const test = heldOut(await stage('test', [selected]));
  return {
    initialWinner,
    tuneEvaluations: tuneEvaluations.map(({ configuration, searchR10, searchTiming }) => ({
      configuration,
      searchR10,
      searchTiming,
    })),
    selected,
    test,
    eligibleForSealed: Object.values(test.guards).every((result) => result === 'pass'),
  };
}

function readSnapshot(file) {
  const bytes = fs.readFileSync(file);
  let snapshot;
  try {
    snapshot = JSON.parse(bytes);
  } catch {
    throw new Error('The private snapshot descriptor is not valid JSON');
  }
  if (
    !snapshot ||
    typeof snapshot.measuredAt !== 'string' ||
    !Number.isFinite(Date.parse(snapshot.measuredAt)) ||
    !Array.isArray(snapshot.stores) ||
    !snapshot.stores.length ||
    !Array.isArray(snapshot.skipped) ||
    snapshot.registered !== snapshot.stores.length + snapshot.skipped.length
  )
    throw new Error('The private snapshot descriptor has inconsistent registry counts');
  const ids = snapshot.stores.map((store) => store?.projectId);
  if (
    ids.some((id) => typeof id !== 'string' || !id) ||
    new Set(ids).size !== ids.length ||
    snapshot.stores.some((store) => store.corpus?.projectId !== store.projectId)
  )
    throw new Error('The private snapshot descriptor has inconsistent store identities');
  return {
    ...snapshot,
    descriptorSha256: sha(bytes),
    storeSetHash: sha(JSON.stringify(ids.sort())),
  };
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
        failure ??= new Error(`Tuning worker ${index + 1} on the ${inputs.half} half: ${cause}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(stores.length, 4) }, work));
  if (failure) throw failure;
  return results;
}

async function main(argv) {
  const required = ['snapshot', 'baseline', 'candidate', 'output'];
  const { values } = parseArgs({
    args: argv,
    options: Object.fromEntries(required.map((name) => [name, { type: 'string' }])),
  });
  if (required.some((name) => !values[name]))
    throw new Error(
      'Usage: tune-recall-quality.js --snapshot FILE --baseline REF --candidate REF --output FILE'
    );
  const output = assertOutsideConfig(values.output);
  if (fs.existsSync(output)) throw new Error('The aggregate output already exists');
  const snapshot = readSnapshot(path.resolve(values.snapshot));
  const checkout = path.resolve(__dirname, '..');
  const scratch = fs.mkdtempSync(path.join(assertOutsideConfig(os.tmpdir()), 'rbook-recall-grid-'));
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const started = performance.now();
  try {
    const baseline = await buildCommit(checkout, values.baseline, path.join(scratch, 'baseline'));
    abort.signal.throwIfAborted();
    const candidateRoot = path.join(scratch, 'candidate');
    const candidate = await buildCommit(checkout, values.candidate, candidateRoot);
    const builds = { baseline, candidate };
    const results = await evaluateGrid((half, configurations) => {
      const stage = path.join(scratch, `${half}-${configurations.length}`);
      fs.mkdirSync(stage);
      console.log(JSON.stringify({ half, configurations: configurations.length }));
      return workers(snapshot.stores, stage, { half, configurations, builds }, abort.signal);
    });
    abort.signal.throwIfAborted();
    const identify = ({ commit, buildHash }) => ({ commit, buildHash });
    const report = {
      schemaVersion: 1,
      snapshot: {
        measuredAt: snapshot.measuredAt,
        descriptorSha256: snapshot.descriptorSha256,
        storeSetHash: snapshot.storeSetHash,
        registered: snapshot.registered,
        measured: snapshot.stores.length,
        skipped: snapshot.skipped.length,
      },
      baseline: identify(baseline),
      candidate: identify(candidate),
      rules: {
        split: 'm02 labelHalf groups by project, citing kind and citing row.',
        selection:
          'Highest exact pooled tune mean search R@10. Ties choose fewer keywords, then a smaller pool, rank 32, then first keywords.',
        scores:
          'A unit is a citing row and target type for search, or a citing row and decision targets for mission and hooks. Recall averages per-unit hit fraction. Age guards use the same R@10 units restricted to the positives in each named age band.',
        interval: BOOTSTRAP,
        timing: 'Nearest-rank p95 of one monotonic duration per search R@10 query.',
        misses: 'One diagnostic class per held-out positive absent from the candidate top ten.',
        guards:
          'Held-out paired search R@10 lower bound must exceed zero. Search and mission R@5 and the two older age bands must have nonnegative upper bounds. Hook per-unit labelled scores must match. Search p95 ratio must be at most 1.2. A missing measurement stays unavailable.',
      },
      ...results,
      elapsedSeconds: Number(((performance.now() - started) / 1000).toFixed(3)),
    };
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(
      JSON.stringify({
        elapsedSeconds: report.elapsedSeconds,
        measuredStores: report.snapshot.measured,
        tuneEvaluations: results.tuneEvaluations.length,
        testEvaluations: 1,
        eligibleForSealed: results.eligibleForSealed,
      })
    );
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Recall tuning failed: ${error.message}`);
    process.exitCode = 1;
  });

module.exports = { evaluateGrid };
