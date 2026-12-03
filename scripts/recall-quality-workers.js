// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Runs the recall workers, one per store or several shards of a large store.
// ABOUTME: Merges shards back into the unsharded unit order, which the seeded intervals depend on.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { surfaces } = require('./recall-quality-report');

const run = promisify(execFile);
/** A store gets one shard per this many decision, learning and mission rows, up to the maximum. */
const ROWS_PER_SHARD = 400;
/**
 * A worker that hangs is stopped after an hour. In sprint 114 every worker of a full run on eight
 * shards finished within eleven minutes at a one-minute load of 2.7; a loaded machine makes a run
 * slower, not wrong.
 */
const WORKER_TIMEOUT_MS = 60 * 60_000;

function shardCount({ corpus }, maximum) {
  const rows = corpus.decisions.length + corpus.learnings.length + corpus.missions.length;
  return Math.max(1, Math.min(maximum, Math.ceil(rows / ROWS_PER_SHARD)));
}

/**
 * Put one store's shards back together. Every unit carries the ordinal of its query, so sorting by
 * it restores the sequence an unsharded run produces: the bootstrap is seeded, and its intervals
 * depend on the order of the units as well as on their values. Timings are only summarized, so
 * their order does not matter. The answer checks and the hook timing come from the first shard.
 */
function mergeShards(parts) {
  const [first] = parts;
  if (
    parts.some(
      (part) =>
        part.projectId !== first.projectId ||
        JSON.stringify([part.labels, part.v2]) !== JSON.stringify([first.labels, first.v2])
    )
  )
    throw new Error('The shards of one store disagree on its labels');
  const inOrder = (units) => {
    const sorted = units.slice().sort((a, b) => a.order - b.order);
    return sorted.map(({ order: _order, ...unit }) => unit);
  };
  const side = (name) => ({
    recall: Object.fromEntries(
      surfaces.map((surface) => [
        surface,
        inOrder(parts.flatMap((part) => part[name].recall[surface])),
      ])
    ),
    queryTimes: Object.fromEntries(
      surfaces.map((surface) => [surface, parts.flatMap((part) => part[name].queryTimes[surface])])
    ),
    cells: inOrder(parts.flatMap((part) => part[name].cells)),
    hookTimes: first[name].hookTimes,
    answers: first[name].answers,
  });
  if (!first.baseline.answers || !first.candidate.answers || !first.baseline.hookTimes)
    throw new Error('The first shard of a store did not return its answer checks');
  return {
    projectId: first.projectId,
    labels: first.labels,
    v2: first.v2,
    baseline: side('baseline'),
    candidate: side('candidate'),
  };
}

/**
 * Score every store, splitting a large one across up to `shards` worker processes. One shard is
 * the unsharded run. At most `Math.max(4, shards)` processes run at once.
 */
async function runWorkers(stores, scratch, inputs, { shards = 1 } = {}) {
  const tasks = stores.flatMap((store, storeIndex) => {
    const count = shardCount(store, shards);
    return Array.from({ length: count }, (_, index) => ({ store, storeIndex, index, count }));
  });
  const parts = stores.map(() => []);
  let next = 0;
  let failure;
  const worker = async () => {
    while (!failure && next < tasks.length) {
      const { store, storeIndex, index, count } = tasks[next++];
      const cwd = path.join(scratch, `store-${storeIndex}-shard-${index}`);
      try {
        fs.mkdirSync(cwd);
        const input = path.join(cwd, 'input.json');
        const output = path.join(cwd, 'scores.json');
        fs.writeFileSync(input, JSON.stringify({ ...inputs, store, shard: { index, count } }), {
          mode: 0o600,
        });
        await run(
          process.execPath,
          [path.join(__dirname, 'recall-quality-retrieval.js'), input, output],
          {
            cwd,
            timeout: WORKER_TIMEOUT_MS,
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
        parts[storeIndex][index] = JSON.parse(fs.readFileSync(output, 'utf8'));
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
  await Promise.all(Array.from({ length: Math.min(Math.max(4, shards), tasks.length) }, worker));
  if (failure) throw failure;
  return parts.map(mergeShards);
}

module.exports = { ROWS_PER_SHARD, mergeShards, runWorkers, shardCount };
