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
  v2LabelSource: labelSource,
} = require('./recall-quality-report');
const { readLedger, recordMeasurement } = require('./recall-quality-record');
const { assertOutsideConfig } = require('./recall-quality-paths');
const { cellsReport, guardsReport, summaryLine } = require('./recall-quality-cells-report');
const { GUARD_LIMITS, guardNames } = require('./tune-recall-quality-report');
const { runWorkers } = require('./recall-quality-workers');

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
  cutoff,
  shards = 1,
  loadAverage1m = Number(os.loadavg()[0].toFixed(2)),
}) {
  if (!Number.isFinite(Date.parse(since)) || !(Date.parse(since) < Date.parse(measuredAt)))
    throw new Error('Supply the previous close measurement time before the snapshot time');
  if (cutoff !== undefined && !(Date.parse(cutoff) <= Date.parse(measuredAt)))
    throw new Error('The cut-off is a time at or before the measurement');
  // The close clock of the replay: the measurement time, or the cut-off of a reproduction.
  const clock = cutoff ?? measuredAt;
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
  // The guards name each store. Names that collide are refused now, not after the scoring.
  const names = guardNames(snapshot.stores);
  const started = performance.now();
  const privateResults = await runWorkers(
    snapshot.stores,
    scratch,
    { builds: { baseline, candidate }, measuredAt, hookSamples, cutoff, clock },
    { shards }
  );
  const scoringSeconds = Number(((performance.now() - started) / 1000).toFixed(3));
  const summary = summarizeStores(privateResults);
  // The parser that labels v1 is the baseline build's. Its hashes make a change that would move
  // the v1 series visible in the report that it moved.
  const extractorSources = Object.fromEntries(
    ['record-link-extractor', 'decision-citations', 'stored-time', 'errors', 'terminal-status'].map(
      (name) => {
        const file = `src/tools/rbook/${name}.ts`;
        return [file, sha(fs.readFileSync(path.join(baseline.root, file)))];
      }
    )
  );
  const frozen = includeFrozen ? measureFrozen(checkout, baseline, candidate) : null;
  const identify = ({ commit, buildHash }) => ({ commit, buildHash });
  const report = {
    schemaVersion: 2,
    measuredAt,
    cutoff: cutoff ?? null,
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
        'searchR10 and searchMrr10 use full citing text. searchR5 uses the citing sentence and searchFullR5 independently queries the full text at top five. R@k is the fraction of labelled positives in the top k averaged over units. MRR is the reciprocal rank of the first positive, or zero.',
      ages: 'For each unit, score only positives in the named age band at the cutoff, keeping original result ranks. Bands use whole elapsed days: under 1, 1–29, 30–90 and over 90.',
      pairing:
        'Within a metric, bootstrap unit means and paired candidate-minus-baseline differences with 10,000 fixed-seed draws. Null means an empty denominator.',
      sliceLimits:
        'Current archived status is retained. Slices have no sprint rows, so due-for-review status is unmeasured. The direct prompt selectors keep their default caps and use a long fixed test deadline and no prior seen IDs.',
      productionHooks:
        'Each citation sentence with v1 decision targets runs through the compiled prompt verb on its historical slice, with a long fixed test deadline and no draft offer. The first prompt starts with an empty digest and empty session. The later prompt starts in a separate session with an explicitly recorded successful empty first delivery. Selected counts the rendered local record IDs before the final output cap. Emitted counts complete local item spans that survive it. Each uses the cap and options of its build, reports mean recall per labelled unit and total items, and includes empty outputs as misses. These isolated cells use no prior seen IDs.',
      queryTiming:
        'Monotonic wall time for each ranking call excluding slice construction. Median and p95 use nearest rank.',
      hookTiming:
        'The same first 10 eligible citation proxies per store and hook from the baseline labels run through fresh CLI processes with the production 800 ms deadline. Later prompts follow an available empty first prompt. Report wall and instrumented query times, and count deadline fail-opens. Bootstrap calls are excluded; query timing counts only calls that reached recall.',
      checks:
        'Model-free checks on each build’s copy of the same store. Supersession measures terminal heads in decision search top 5, builds-on measures local decision evidence in top 5, mission measures cited nonsuperseded targets surfaced at mission start.',
      v2Labels:
        'v2 extends v1 with plain mentions such as "decision 1234", decision evidence and supersedes links, and mission objectives. The plain-mention rule recognizes singular IDs of two to five digits and plural lists of three- to five-digit IDs, including repeated nouns and wrapped lists. Local possessives can identify records. Foreign possessives, quantities, units, numeric ranges and ratios, and calendar suffixes outside a list do not supply labels. The adjudicated cases and fresh audit are under rbook/research/2026-12-s115-build/m02/. Every v1 row and positive is among the v2 labels. Positives superseded at the scoring clock are excluded from each v2 denominator and counted separately. The existing hook and mission-start series use v1 labels.',
      v2Cells:
        'Search cells score the citing sentence and full citing text at top five and top ten, and the citing sentence with every citation span blanked at top five, which is the real-use cell. A unit whose positives come only from evidence or supersedes links has no citing sentence and contributes only to the full-text search cells. A unit that has a citing sentence keeps all its eligible positives in the sentence cells, those known only from links included. missionObjectiveR5 separately scores decision targets for v2 mission-objective units at the citing time, using each build’s buildMissionSearchText and findRelevantDecisions.',
      oldBands:
        'For positives 30 to 90 days and over 90 days old at the citing time: units, recall, the paired difference, and the smallest paired change the band can detect at 80% power and a two-sided 95% level, by the larger of the observed spread and a planning spread of 0.373 and 0.31. The statement gives that change in points, rounded up to one decimal, and says in words when the band cannot detect 10 points.',
      replay:
        'The same units searched again on the store as it stood at the close clock with the citing row removed, banded by each positive’s age at that clock, and for the release build the change within each unit from the citing time. Each replay band states the smallest paired change it can detect, by the old bands’ rule. It asks whether the same question, asked later, still finds the record; it does not measure a new question reaching back. Its caveats count what the replay has that the citing time did not. citedWithPositive: units whose citing row is cited, in the text of a later row of the unit’s own target type, together with one of the unit’s positives; that later row is in the replay’s store, and a search that starts from it reaches the positive through the citation. It is an upper bound: a later row that is itself superseded at the close clock is counted, though no search starts from it. bareLinksToCitingRows: positives that the citing row’s text also names by a bare "#N", and whose target is itself a citing row; in that row’s own replay the bare id no longer finds its target. sharingAnId counts those whose number another kind’s row also holds, an upper bound on the bare ids that can resolve to that other row in the replay: it happens only where the other row is earlier than the row that holds the bare id. A bare id that was ambiguous when written, in a row that no typed citation labelled, can gain a link the same way and is not counted. supersedesOnlyPositives: positives known only from a supersedes link, which are superseded at the close clock by construction and so drop out of the replay.',
      guards: `Each surface compares release minus baseline with no recall floor. The guarded surfaces are searchR10, searchR5, searchFullR5 and missionR5 on v1 labels, and missionObjectiveR5 on v2 labels. A store of ${GUARD_LIMITS.storeUnits} or more units, the stratum of stores under ${GUARD_LIMITS.smallStoreUnits} units, or the stratum of units whose target table held under ${GUARD_LIMITS.smallTableRows} eligible rows at the citing time fails when its paired 95% interval is wholly below 0. Eligible rows have any status except superseded. A stratum under ${GUARD_LIMITS.stratumUnits} units is reported as unavailable, with its observed unit count. guarded counts the applicable store and stratum guards across all five surfaces. A store under ${GUARD_LIMITS.storeUnits} units contributes only through an eligible stratum. Even a guarded store can pass with up to three units worse and none better.`,
      cutoff:
        'With a cut-off, labels, ranking, cells and the replay use only rows created at or before it, with rows whose creation time is unknown, which the labels count apart; a mission started after it counts as not yet started; and the replay’s clock is the cut-off. The answer checks, hook timing and use window still read the stores as staged.',
      trend:
        'The trend sets the release build’s level beside the previous ledger point’s, as unit-weighted means over the stores both measured. A series the previous point does not carry is null. v2 cells and age bands compare only across equal, known label-rule hashes. The trend gives the reason when it cannot compare them. Replay figures are comparable only within one close.',
      run: 'elapsedSeconds is the whole command, builds and snapshot included, and scoringSeconds the worker passes alone. loadAverage1m is the machine’s one-minute load average when the command started. Up to four workers, or as many as there are shards if that is more, run at once, so the query and hook timings rise with the shard count: compare timings inside one report, never with a report made on another shard count, which every schema 1 report is.',
    },
    hybrid: { available: false, reason: 'historical_slices_do_not_carry_vectors' },
    labelRule: {
      v1: 'v1: citations the production parser accepts',
      v2: null,
      // The v2 rule is this checkout's. A change to its source moves the v2 series.
      v2Source: { [labelSource]: sha(fs.readFileSync(path.join(__dirname, '..', labelSource))) },
    },
    extractorSources,
    ...summary,
    v2: cellsReport(privateResults, clock),
    guards: guardsReport(privateResults, names),
    frozen,
    use,
    trend: null,
    run: { shards, scoringSeconds, loadAverage1m, cpus: os.cpus().length },
  };
  report.labelRule.v2 = report.v2.labelRule;
  report.summary = summaryLine(report);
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
      until: { type: 'string' },
      shards: { type: 'string' },
    },
  });
  const { baseline, candidate, since, registry, output, sprint, record: point, until } = values;
  const shards = Number(values.shards ?? 8);
  if (
    !baseline ||
    !candidate ||
    !registry ||
    !output ||
    !Number.isFinite(Date.parse(since)) ||
    !Number.isSafeInteger(shards) ||
    shards < 1 ||
    (until !== undefined && !Number.isFinite(Date.parse(until))) ||
    (point && (!/^sprint-[0-9]+$/.test(sprint ?? '') || !['baseline', 'close'].includes(point)))
  ) {
    throw new Error(
      'Usage: measure-recall-quality.js --baseline REF --candidate REF --registry FILE --since ISO_TIME --output FILE [--sprint sprint-N --record baseline|close] [--until ISO_TIME] [--shards N]'
    );
  }
  // A cut-off reproduces an earlier measurement. It is evidence, never a new point of the series.
  if (point && until) throw new Error('A measurement with a cut-off cannot be recorded');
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
  // Read before the builds, which load the machine themselves.
  const loadAverage1m = Number(os.loadavg()[0].toFixed(2));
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
      cutoff: until && new Date(Date.parse(until)).toISOString(),
      shards,
      loadAverage1m,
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
        loadAverage1m: report.run.loadAverage1m,
        shards,
        summary: report.summary,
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
