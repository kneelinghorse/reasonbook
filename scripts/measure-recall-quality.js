#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Compares compiled commits on one private, read-only snapshot of registered projects.
// ABOUTME: The report, trend ledger and roadmap record aggregates only and scratch is always removed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { promisify, parseArgs } = require('util');
const { performance } = require('perf_hooks');
const { sha } = require('./retrieval-quality-fixture');
const { runGate } = require('./retrieval-quality-gate');
const { captureStores } = require('./recall-quality-snapshot');
const { captureUseInputs } = require('./recall-quality-use');
const {
  summarizeStores,
  measurementTrend,
  ledgerEntry,
  pairScores,
} = require('./recall-quality-report');
const { readLedger, recordMeasurement } = require('./recall-quality-record');
const { assertOutsideConfig } = require('./recall-quality-paths');

const run = promisify(execFile);
const defaultCheckout = path.resolve(__dirname, '..');
const git = (checkout, args) =>
  execFileSync('git', args, {
    cwd: checkout,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

async function buildCommit(checkout, ref, root) {
  const commit = git(checkout, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  fs.mkdirSync(root);
  const archive = path.join(root, 'source.tar');
  await run(
    'git',
    [
      'archive',
      '--format=tar',
      '-o',
      archive,
      commit,
      'src',
      'scripts',
      'tsconfig.json',
      'package.json',
    ],
    { cwd: checkout }
  );
  await run('tar', ['-xf', archive, '-C', root]);
  fs.unlinkSync(archive);
  fs.symlinkSync(path.join(checkout, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  const node = (args) => run(process.execPath, args, { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  await node([path.join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json']);
  await node(['scripts/generate-build-manifest.js']);
  const { buildHash } = JSON.parse(fs.readFileSync(path.join(root, 'dist/.build-manifest.json')));
  if (!/^[a-f0-9]{64}$/.test(buildHash)) throw new Error('Cannot verify scratch build hash');
  return { root, commit, buildHash };
}

async function workers(stores, scratch, inputs) {
  const results = new Array(stores.length);
  let next = 0;
  let failure;
  const worker = async () => {
    while (!failure && next < stores.length) {
      const index = next++;
      const store = stores[index];
      const cwd = path.join(scratch, `store-${index}`);
      try {
        fs.mkdirSync(cwd);
        const input = path.join(cwd, 'input.json');
        const output = path.join(cwd, 'scores.json');
        fs.writeFileSync(input, JSON.stringify({ ...inputs, store }), { mode: 0o600 });
        await run(
          process.execPath,
          [path.join(__dirname, 'recall-quality-retrieval.js'), input, output],
          {
            cwd,
            timeout: 12 * 60_000,
            env: {
              PATH: process.env.PATH,
              TMPDIR: cwd,
              TMP: cwd,
              TEMP: cwd,
              RBOOK_CONFIG_DIR: path.join(cwd, 'config'),
              RBOOK_MODEL_CACHE_DIR: path.join(cwd, 'models'),
              RBOOK_OFFLINE_EMBEDDINGS: '1',
              RBOOK_CHECKPOINT_SYNC: 'off',
            },
          }
        );
        results[index] = JSON.parse(fs.readFileSync(output, 'utf8'));
      } catch (error) {
        const diagnostic =
          /^(Recall worker failed at [a-z-]+(?: \(HOOK_SAMPLE [A-Za-z0-9= /-]+\))?\.)$/m.exec(
            error.stderr ?? ''
          )?.[1];
        failure ??= new Error(
          `Registered project ${store.projectId}: ${diagnostic ?? 'recall worker did not finish'}`
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, stores.length) }, worker));
  if (failure) throw failure;
  return results;
}

function measureFrozen(checkout, baseline, candidate) {
  const evaluate = ({ root }) => {
    const result = { controls: [] };
    result.summary = runGate({
      root: checkout,
      sourceRoot: root,
      onControls: (counts) => {
        result.controls = counts;
      },
    });
    return result;
  };
  const before = evaluate(baseline);
  const after = baseline.commit === candidate.commit ? before : evaluate(candidate);
  const pairedControls = (valueOf) => {
    const scores = ({ controls }) =>
      controls.map((count, id) => ({
        id,
        score: valueOf(count),
        hits: valueOf(count),
        positives: 1,
      }));
    return pairScores(scores(before), scores(after));
  };
  return {
    baseline: before.summary,
    candidate: after.summary,
    noRelevance: {
      nonempty: pairedControls((count) => Number(count > 0)),
      emittedPerPrompt: pairedControls((count) => count),
    },
  };
}

async function measureSnapshot({
  checkout,
  snapshot,
  scratch,
  baseline,
  candidate,
  since,
  measuredAt,
  previous,
  includeFrozen = true,
  hookSamples = 10,
  env = process.env,
}) {
  if (!Number.isFinite(Date.parse(since)) || !(Date.parse(since) < Date.parse(measuredAt)))
    throw new Error('Supply the previous close measurement time before the snapshot time');
  fs.mkdirSync(scratch);
  const use = (snapshot.use ??= captureUseInputs({
    checkout,
    stores: snapshot.stores,
    since,
    measuredAt,
    env,
    readerRoot: candidate.root,
  }));
  if (use.window.since !== since || use.window.until !== measuredAt)
    throw new Error('Recall-use window does not match the captured snapshot');
  const privateResults = await workers(snapshot.stores, scratch, {
    builds: { baseline, candidate },
    measuredAt,
    hookSamples,
  });
  const summary = summarizeStores(privateResults);
  const frozen = includeFrozen ? measureFrozen(checkout, baseline, candidate) : null;
  const identify = ({ commit, buildHash }) => ({ commit, buildHash });
  const report = {
    schemaVersion: 1,
    measuredAt,
    host: os.hostname(),
    baseline: identify(baseline),
    candidate: identify(candidate),
    storeSetHash: sha(JSON.stringify(snapshot.stores.map(({ projectId }) => projectId).sort())),
    registered: snapshot.registered,
    stores: snapshot.stores.map(({ projectId, name, hasVectors }, index) => ({
      projectId,
      name,
      sourceHasVectors: hasVectors === true,
      ...privateResults[index].labels,
    })),
    skipped: snapshot.skipped,
    rules: {
      clock:
        'Historical search and hook ranking use the citing row cutoff; answer checks and the use window end at measuredAt.',
      split:
        'Low bit of the first hexadecimal SHA-256 digit of JSON [project ID, citing kind, citing row ID], 0 tune and 1 test. Both typed units of a citing row share a half.',
      labels:
        'Baseline production extractor on prior-only collision inventory, paired on identical labels. Sources with unknown creation times and typed units affected by unknown-time targets are excluded and counted. Search units are citing row by target type. Mission and hook units use decision targets.',
      ranking:
        'R@10 and MRR@10 use full citing text; search R@5 uses the citing sentence. R@k is the fraction of labelled positives in the top k averaged over units; MRR is the reciprocal rank of the first positive, or zero.',
      ages: 'For each unit, score only positives in the named age band at the cutoff, keeping original result ranks. Bands use whole elapsed days: under 1, 1–29, 30–90 and over 90.',
      pairing:
        'Within a metric, bootstrap unit means and paired candidate-minus-baseline differences with 10,000 fixed-seed draws. Null means an empty denominator.',
      sliceLimits:
        'Current archived status is retained. Slices have no sprint rows, so due-for-review status is unmeasured. Prompt recall uses a long fixed test deadline and no prior seen IDs.',
      queryTiming:
        'Monotonic wall time for each ranking call excluding slice construction. Median and p95 use nearest rank.',
      hookTiming:
        'The same first 10 eligible citation proxies per store and hook from the baseline labels run through fresh CLI processes with the production 800 ms deadline. Later prompts follow an available empty first prompt. Report wall and instrumented query times, and count deadline fail-opens. Bootstrap calls are excluded; query timing counts only calls that reached recall.',
      checks:
        'Model-free checks on each build’s copy of the same store. Supersession measures terminal heads in decision search top 5, builds-on measures local decision evidence in top 5, mission measures cited nonsuperseded targets surfaced at mission start.',
    },
    hybrid: { available: false, reason: 'historical_slices_do_not_carry_vectors' },
    ...summary,
    frozen,
    use,
    trend: null,
  };
  if (previous) report.trend = measurementTrend(previous, ledgerEntry(report, '', ''));
  return report;
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      registry: { type: 'string' },
      since: { type: 'string' },
      output: { type: 'string' },
      sprint: { type: 'string' },
      record: { type: 'string' },
    },
  });
  const { baseline, candidate, since, registry, output, sprint, record: point } = values;
  if (
    !baseline ||
    !candidate ||
    !registry ||
    !output ||
    !Number.isFinite(Date.parse(since)) ||
    (point && (!/^sprint-[0-9]+$/.test(sprint ?? '') || !['baseline', 'close'].includes(point)))
  ) {
    throw new Error(
      'Usage: measure-recall-quality.js --baseline REF --candidate REF --registry FILE --since ISO_TIME --output FILE [--sprint sprint-N --record baseline|close]'
    );
  }
  const checkout = defaultCheckout;
  const outputPath = assertOutsideConfig(output);
  if (point && !outputPath.startsWith(path.join(checkout, 'rbook/research') + path.sep))
    throw new Error('A recorded report belongs under rbook/research');
  const ledger = readLedger(checkout);
  if (point && ledger.some((line) => line.sprint === sprint && line.point === point))
    throw new Error(`The ${point} for ${sprint} is already recorded`);
  const scratch = fs.mkdtempSync(
    path.join(assertOutsideConfig(os.tmpdir()), 'rbook-recall-quality-')
  );
  const started = performance.now();
  try {
    const before = await buildCommit(checkout, baseline, path.join(scratch, 'baseline'));
    const candidateCommit = git(checkout, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${candidate}^{commit}`,
    ]);
    const after =
      candidateCommit === before.commit
        ? before
        : await buildCommit(checkout, candidateCommit, path.join(scratch, 'candidate'));
    const compat = require(path.join(after.root, 'dist/intelligence/legacy-compat'));
    const snapshotRoot = path.join(scratch, 'snapshot');
    fs.mkdirSync(snapshotRoot);
    const snapshot = await captureStores({
      registry: path.resolve(registry),
      scratch: snapshotRoot,
      configRoot: compat.resolveConfigDirectory(process.env, os.homedir(), { quiet: true }),
      resolveRecordPaths: compat.resolveRecordPaths,
    });
    const measuredAt = new Date().toISOString();
    const report = await measureSnapshot({
      checkout,
      snapshot,
      scratch: path.join(scratch, 'evaluations'),
      baseline: before,
      candidate: after,
      since,
      measuredAt,
      previous: ledger.at(-1),
    });
    report.elapsedSeconds = Number(((performance.now() - started) / 1000).toFixed(3));
    if (point) recordMeasurement(report, checkout, sprint, point, outputPath, ledger);
    else {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    }
    console.log(
      JSON.stringify({
        measuredAt,
        elapsedSeconds: report.elapsedSeconds,
        registered: report.registered,
        measured: report.stores.length,
        skipped: report.skipped.length,
      })
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Recall quality measurement failed: ${error.message}`);
    process.exitCode = 1;
  });

module.exports = { buildCommit, measureSnapshot };
