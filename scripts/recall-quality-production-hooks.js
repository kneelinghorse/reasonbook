// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Measures citation recall through each build's compiled prompt verb and delivery runtime.
// ABOUTME: Keeps historical citation cells and fresh-process deadline timing on separate paths.

const fs = require('fs');
const path = require('path');

async function measureProductionPrompt(source, slice, prompt, options) {
  const { run } = source.moduleAt('cli/prompt');
  const { capText, HOOK_CAPS } = source.moduleAt('cli/core');
  const { emittedRenderedIds } = source.moduleAt('cli/telemetry');
  const { env, rawSessionId, deadlineAtMs, later } = options;
  if (later) {
    const { deliverFirstPrompt } = source.moduleAt('cli/recall-runtime');
    // A successful empty first delivery gives both builds identical later state and no seen IDs.
    deliverFirstPrompt(
      { dbPath: slice.dbPath, env, rawSessionId, deadlineAtMs },
      () => ({ text: '', items: [], returnedIds: [] }),
      () => ''
    );
  }
  const result = { selected: [], emitted: [], emittedCharacters: 0 };
  const delivery = (
    await source.captureToolCall('read', () =>
      run({
        event: 'prompt',
        input: { session_id: rawSessionId, prompt },
        io: {
          env,
          cwd: slice.root,
          readStdin: async () => '',
          stdout: () => {},
          stderr: () => {},
        },
        resolution: {
          kind: 'store',
          projectRoot: slice.root,
          dbPath: slice.dbPath,
          source: 'explicit',
        },
        ambient: 'on',
        harness: 'claude',
        deadlineAtMs,
        // The historical slice has no draft turn or offer competing with the recall budget.
        claimDraftTurn: () => null,
      })
    )
  ).value;
  if (!delivery) return result;
  const emit = (context) => {
    if (Date.now() >= deadlineAtMs) throw new Error('hook delivery deadline exceeded');
    const plain = typeof context === 'string';
    const capped = capText(plain ? context : context.text, HOOK_CAPS.prompt);
    result.emittedCharacters = capped.length;
    if (!plain) {
      result.selected = [...context.returnedIds];
      result.emitted = emittedRenderedIds(context, capped);
    }
    return capped;
  };
  if (typeof delivery === 'string') emit(delivery);
  else await source.captureToolCall('read', async () => delivery.deliver(emit));
  return result;
}

async function measureProductionHookUnit(source, slice, query, positiveIds, order) {
  // The real runtime rejects config inside a project, including a scratch project.
  const config = slice.root + '-hook-config';
  const env = { RBOOK_CONFIG_DIR: config, RBOOK_PROJECT_ROOT: slice.root };
  const deadlineAtMs = query.cutoff + 60_000;
  const score = (ids) => {
    const hits = positiveIds.filter((id) => ids.includes(id)).length;
    return { hits, score: hits / positiveIds.length, items: ids.length };
  };
  const measure = async (later) => {
    const { selected, emitted } = await measureProductionPrompt(source, slice, query.cite, {
      env,
      deadlineAtMs,
      later,
      rawSessionId: later ? 'citation-later' : 'citation-first',
    });
    return { selected: score(selected), emitted: score(emitted) };
  };
  try {
    return {
      id: JSON.stringify([query.id, 'decision']),
      order,
      positives: positiveIds.length,
      firstPrompt: await measure(false),
      laterPrompt: await measure(true),
    };
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
  }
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

module.exports = { measureProductionPrompt, measureProductionHookUnit, measureHookDeadline };
