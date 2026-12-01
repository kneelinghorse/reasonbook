// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Observes recall query duration inside a fresh built prompt hook with its real deadline.
// ABOUTME: The isolated child writes durations and deadline flags, never inputs or record contents.

const Module = require('module');
const { performance } = require('perf_hooks');
const fs = require('fs');

const output = process.env.RBOOK_MEASUREMENT_HOOK_SAMPLE;
if (output) {
  const observed = [];
  const wrapped = new WeakSet();
  const load = Module._load;
  Module._load = function (request, ...args) {
    const loaded = load.call(this, request, ...args);
    const key = request.endsWith('/first-prompt-recall')
      ? 'recallFirstPrompt'
      : request.endsWith('/later-prompt-recall')
        ? 'recallLaterPrompt'
        : null;
    if (key && typeof loaded[key] === 'function' && !wrapped.has(loaded)) {
      wrapped.add(loaded);
      const recall = loaded[key];
      loaded[key] = function (...input) {
        const started = performance.now();
        const result = recall.apply(this, input);
        observed.push({
          queryMs: performance.now() - started,
          deadline: result.warnings.includes('recall_deadline'),
        });
        return result;
      };
    }
    return loaded;
  };
  process.once('exit', () => fs.writeFileSync(output, JSON.stringify(observed)));
}
