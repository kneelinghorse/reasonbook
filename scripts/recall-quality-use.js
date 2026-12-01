// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Counts observed recall use in a close-to-close window without publishing private identities.
// ABOUTME: Reads machine-local telemetry and reconstructs prompt status from read-only store copies.
const path = require('path');
const Database = require('better-sqlite3');

const HARNESSES = ['claude-code', 'codex', 'unknown'];
const SURFACES = ['digest', 'prompt', 'mission'];
const TYPES = ['decisions', 'learnings', 'nextSteps'];
const DAY_MS = 86_400_000;
const RULES = {
  window:
    '(Previous close measurement time, snapshot time]. A use must occur inside the same window.',
  citeThrough:
    'Distinct (store, harness session, typed id, surface) from a successful hook injection or mission start. A later successful explicit show or instrumented record use in the same store and session gives credit. The upper bound also credits later unkeyed use in that store. Temporal credit cannot establish causal or uninstrumented use. A bare #N is treated as a local decision by telemetry.',
  excluded:
    'Standing constraints and snapshot evergreen learnings are counted apart. Other exposures without a successful Stop in the window are turnless. Exposures without a harness key cannot join.',
  repeated:
    'One local item per store and typed id with exposures in at least two distinct turn-completing sessions, no successful use in those sessions, and a second count after upper-bound credit.',
  keyed:
    'MCP events carrying a validated 16-hex session key divided by all MCP events in the store bucket. Harness comes from a matching hook session first, then the client name when known. Zero denominators are unavailable.',
  promptStatus:
    'Counts each emitted typed id in a successful prompt event. Archived or superseded requires a matching, unconflicted live status change authored on the measured replica before injection. A review stamp or a sprint close cannot establish when a status was written, and a remote change clock cannot date its local application. An active snapshot row is assessed for due at injection using completed sprints, the 280-day review window, and the decision evidence, successor and evergreen exclusions. Missing lifecycle history and later reviews can make chronology unknown. The two shares use reconstructed stale IDs, with unknown IDs added in the upper share.',
};

const byKey = (keys, value) => Object.fromEntries(keys.map((key) => [key, value()]));
const ratio = (n, d) => (d ? n / d : null);
const typed = (ids) => [...new Set((ids ?? []).filter((id) => /^[dlcn]:[1-9]\d*$/.test(id)))];
const successful = (event) => event.ok && !event.refused && !event.failOpen;
const sessionOf = (event) => /^(?:ext:)?([a-f0-9]{16})$/.exec(event.session)?.[1] ?? null;
const harnessOf = (client) => {
  if (/^codex(?:[-_/]|$)/i.test(client)) return 'codex';
  if (/^claude(?:[-_/]|$)/i.test(client)) return 'claude-code';
  return 'unknown';
};

function tallies() {
  return {
    citeThrough: byKey(HARNESSES, () =>
      byKey(SURFACES, () => ({ exposed: 0, used: 0, upper: 0, sessions: 0 }))
    ),
    excluded: { rules: 0, turnless: 0, turnlessSessions: 0, unkeyed: 0 },
    repeated: { neverUsed: 0, neverUsedEvenUnderUpper: 0, byType: byKey(TYPES, () => 0) },
    mcp: byKey(HARNESSES, () => ({ total: 0, keyed: 0 })),
    promptStatus: { injected: 0, archived: 0, superseded: 0, due: 0, current: 0, unknown: 0 },
  };
}

function publish(tally) {
  for (const harness of HARNESSES) {
    const mcp = tally.mcp[harness];
    mcp.share = ratio(mcp.keyed, mcp.total);
    for (const surface of SURFACES) {
      const row = tally.citeThrough[harness][surface];
      row.ratio = ratio(row.used, row.exposed);
      row.upperRatio = ratio(row.upper, row.exposed);
    }
  }
  const status = tally.promptStatus;
  const stale = status.archived + status.superseded + status.due;
  status.lowerShare = ratio(stale, status.injected);
  status.upperShare = ratio(stale + status.unknown, status.injected);
  return tally;
}

function addTallies(into, from) {
  for (const [key, value] of Object.entries(from)) {
    if (typeof value === 'number') into[key] += value;
    else addTallies(into[key], value);
  }
}

// Solo store events do not carry per-row status transitions. A shared row's singleton,
// unconflicted local head witnesses the write that produced its materialized field.
function localLifecycleHeads(db, projectId) {
  const key = (entity, id, field) => JSON.stringify([entity, id, field]);
  const heads = new Map();
  const tables = db
    .prepare(
      `
    SELECT count(*) FROM sqlite_master WHERE type = 'table'
      AND name IN ('metadata', 'record_heads', 'record_changes', 'record_conflicts')
  `
    )
    .pluck()
    .get();
  if (tables === 4) {
    const rows = db
      .prepare(
        `
      SELECT h.entity, h.entity_id, h.field, c.value, c.hlc
      FROM record_heads h JOIN record_changes c USING (change_id, entity, entity_id, field)
      WHERE h.entity IN ('strategic_decisions', 'learnings')
        AND h.field IN ('status', 'superseded_by') AND c.kind = 'set' AND c.project_id = ?
        AND c.replica_id = (SELECT trim(value) FROM metadata WHERE key = 'replica_id')
        AND NOT EXISTS (
          SELECT 1 FROM record_conflicts f
          WHERE f.entity = h.entity AND f.entity_id = h.entity_id AND f.field = h.field
        )
        AND NOT EXISTS (
          SELECT 1 FROM record_heads other
          WHERE other.entity = h.entity AND other.entity_id = h.entity_id AND other.field = h.field
            AND other.change_id <> h.change_id
        )
    `
      )
      .all(projectId);
    for (const row of rows) {
      const match = /^(\d{13})-\d{6}$/.exec(row.hlc);
      if (match)
        heads.set(key(row.entity, row.entity_id, row.field), {
          value: row.value,
          time: Number(match[1]),
        });
    }
  }
  return (entity, stable, field, value) => {
    const head = heads.get(key(entity, stable, field));
    return head?.value === JSON.stringify(value) ? head.time : NaN;
  };
}

function readStore(copy, clock, threshold) {
  const db = new Database(copy.file, { readonly: true, fileMustExist: true, timeout: 250 });
  try {
    // As in the opener, a genuinely absent optional column changes the available predicate.
    // A failed SQL read throws and is reported as unavailable by the measurement runner.
    const read = (table, required, optional) => {
      const columns = new Set(
        db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map(({ name }) => name)
      );
      if (!required.every((name) => columns.has(name)))
        throw new Error('incompatible review schema');
      const fields = [
        ...required,
        ...optional.map((name) => (columns.has(name) ? name : `NULL AS ${name}`)),
      ];
      const scoped = columns.has('project_id');
      return db
        .prepare(
          `SELECT ${fields.join(', ')} FROM ${table}${scoped ? ' WHERE project_id IS NULL OR project_id = ?' : ''}`
        )
        .all(...(scoped ? [copy.projectId] : []));
    };
    const base = ['id', 'status', 'created_at'];
    const review = ['sprint_id', 'last_reviewed_at', 'stable_event_id'];
    const decisionRows = read('strategic_decisions', base, [
      ...review,
      'superseded_by',
      'evidence',
    ]);
    const learningRows = read('learnings', base, [...review, 'evergreen']);
    const auditedAt = localLifecycleHeads(db, copy.projectId);
    const sprints = read('sprints', ['id', 'status'], ['end_date']);
    const closes = new Map(
      sprints
        .filter((sprint) => sprint.status?.toLowerCase() === 'completed')
        .map((sprint) => [sprint.id, clock(sprint.end_date)])
        .filter(([, close]) => Number.isFinite(close))
    );
    const closeTimes = [...closes.values()];
    const decisions = new Map(decisionRows.map((row) => [row.id, row]));
    const learnings = new Map(learningRows.map((row) => [row.id, row]));
    const successors = new Map();
    for (const row of decisionRows) {
      if (row.superseded_by == null) continue;
      const next = decisions.get(row.superseded_by);
      if (!next) continue;
      const possibleSince = Math.max(clock(row.created_at), clock(next.created_at));
      const auditedPointer = auditedAt(
        'strategic_decisions',
        row.stable_event_id,
        'superseded_by',
        { ref: next.stable_event_id }
      );
      const origins = successors.get(next.id) ?? [];
      origins.push({
        possibleSince,
        observedBy: auditedPointer >= possibleSince ? auditedPointer : NaN,
      });
      successors.set(next.id, origins);
    }
    return {
      isRule: (id) =>
        id.startsWith('c:') ||
        (id.startsWith('l:') && learnings.get(Number(id.slice(2)))?.evergreen === 1),
      classify(id, instant) {
        const which = id[0];
        const rows = which === 'd' ? decisions : which === 'l' ? learnings : null;
        const row = rows?.get(Number(id.slice(2)));
        if (!row) return 'unknown';
        const created = clock(row.created_at);
        if (!(created <= instant)) return 'unknown';
        const statusAt = auditedAt(
          which === 'd' ? 'strategic_decisions' : 'learnings',
          row.stable_event_id,
          'status',
          row.status
        );
        if (row.status === 'archived' || row.status === 'superseded')
          return statusAt >= created && statusAt < instant ? row.status : 'unknown';
        if (row.status !== 'active' || statusAt >= instant) return 'unknown';
        const reviewed = clock(row.last_reviewed_at);
        if (row.last_reviewed_at != null && !(reviewed <= instant)) return 'unknown';
        const ownClose = closes.get(row.sprint_id);
        const since = ownClose <= instant ? ownClose : created;
        if (
          closeTimes.filter((close) => close > since && close <= instant).length < threshold ||
          reviewed >= instant - 280 * DAY_MS ||
          (row.evidence != null && row.evidence !== '[]' && row.evidence !== '') ||
          row.evergreen === 1
        )
          return 'current';
        const links = successors.get(row.id) ?? [];
        if (which === 'd' && links.some((link) => link.observedBy < instant)) return 'current';
        if (which === 'd' && links.some((link) => !(link.possibleSince > instant)))
          return 'unknown';
        return 'due';
      },
    };
  } finally {
    db.close();
  }
}

function measureStore(events, store, readers) {
  const tally = tallies();
  const turns = new Set();
  const clients = new Map();
  const exposures = new Map();
  const keyedUses = new Map();
  const unkeyedUses = new Map();
  for (const { event } of events) {
    if (event.surface !== 'hook' || !successful(event)) continue;
    const session = sessionOf(event);
    if (!session) continue;
    const harness = harnessOf(event.client);
    if (harness !== 'unknown') clients.set(session, harness);
    if (event.tool === 'hook stop') turns.add(session);
  }
  for (const { event, time } of events) {
    const session = sessionOf(event);
    const harness = clients.get(session) ?? harnessOf(event.client);
    const tool = readers.toolNameSuffix(event.tool);
    if (event.surface === 'mcp') {
      tally.mcp[harness].total++;
      if (session) tally.mcp[harness].keyed++;
    }
    if (!successful(event)) continue;
    const isHook = event.surface === 'hook';
    const surface =
      isHook && event.tool === 'hook session-start'
        ? 'digest'
        : isHook && event.tool === 'hook prompt'
          ? 'prompt'
          : event.surface === 'mcp' && tool === 'mission_transition' && event.action === 'start'
            ? 'mission'
            : null;
    const injected = surface === 'mission' ? event.idsReturned : event.idsInjected;
    if (surface) {
      for (const id of typed(injected)) {
        if (surface === 'prompt') {
          tally.promptStatus.injected++;
          tally.promptStatus[store.classify(id, time)]++;
        }
        if (!session) {
          tally.excluded.unkeyed++;
          continue;
        }
        const key = `${session}\0${id}\0${surface}`;
        if (!exposures.has(key)) exposures.set(key, { session, harness, id, surface, time });
      }
    }
    // idsCited comes from usedIds, which knows the receipt-confirmed write and next-step show paths.
    const shown =
      event.action === 'show' && ['decisions', 'learnings'].includes(tool) ? event.idsReturned : [];
    for (const id of typed([...(shown ?? []), ...(event.idsCited ?? [])])) {
      if (session) keyedUses.set(`${session}\0${id}`, time);
      else unkeyedUses.set(id, time);
    }
  }
  const turnless = new Set();
  const creditedSessions = new Set();
  const items = new Map();
  for (const { session, harness, id, surface, time } of exposures.values()) {
    if (store.isRule(id)) {
      tally.excluded.rules++;
      continue;
    }
    if (!turns.has(session)) {
      tally.excluded.turnless++;
      turnless.add(session);
      continue;
    }
    const row = tally.citeThrough[harness][surface];
    const sessionKey = `${harness}\0${surface}\0${session}`;
    if (!creditedSessions.has(sessionKey)) {
      creditedSessions.add(sessionKey);
      row.sessions++;
    }
    const used = keyedUses.get(`${session}\0${id}`) > time;
    const upper = used || unkeyedUses.get(id) > time;
    row.exposed++;
    row.used += Number(used);
    row.upper += Number(upper);
    const item = items.get(id) ?? { sessions: new Set(), used: false, upper: false };
    item.sessions.add(session);
    item.used ||= used;
    item.upper ||= upper;
    items.set(id, item);
  }
  tally.excluded.turnlessSessions = turnless.size;
  for (const [id, { sessions, used, upper }] of items) {
    if (sessions.size < 2 || used) continue;
    tally.repeated.neverUsed++;
    if (!upper) tally.repeated.neverUsedEvenUnderUpper++;
    tally.repeated.byType[{ d: 'decisions', l: 'learnings', n: 'nextSteps' }[id[0]]]++;
  }
  return tally;
}

function loadReaders(root) {
  const dist = (file) => require(path.join(root, 'dist', file + '.js'));
  return {
    readTelemetryReport: dist('tools/rbook/local-telemetry').readTelemetryReport,
    storedTimeMs: dist('tools/rbook/stored-time').storedTimeMs,
    toolNameSuffix: dist('intelligence/legacy-compat').toolNameSuffix,
    DEFAULT_STALENESS_THRESHOLD: dist('tools/rbook/staleness-detection')
      .DEFAULT_STALENESS_THRESHOLD,
  };
}

/** Call once per snapshot with the telemetry config, before starting any isolated evaluation. */
function captureUseInputs({
  checkout,
  stores,
  since,
  measuredAt,
  env = process.env,
  readerRoot = checkout,
  readers = loadReaders(readerRoot),
}) {
  const clock = readers.storedTimeMs;
  const window = { since, until: measuredAt };
  const last = clock(measuredAt);
  const first = clock(since);
  if (!Number.isFinite(last) || (since != null && !(first <= last)))
    throw new Error('Invalid recall-use measurement window');
  if (since == null)
    return { available: false, window, rules: RULES, reason: 'No previous close measurement time' };
  const pooled = tallies();
  const thresholdOverride = Number.parseInt(
    env.RBOOK_STALENESS_THRESHOLD_SPRINTS ?? env.CMOS_STALENESS_THRESHOLD_SPRINTS,
    10
  );
  const threshold = thresholdOverride > 0 ? thresholdOverride : readers.DEFAULT_STALENESS_THRESHOLD;
  const projects = stores.map((copy) => {
    const { records, ...telemetry } = readers.readTelemetryReport(
      { projectId: copy.projectId, dbPath: copy.sourcePath },
      env
    );
    const events = records
      .map((event) => ({ event, time: clock(event.ts) }))
      .filter(({ time }) => time > first && time <= last)
      .sort((a, b) => a.time - b.time);
    let reviewData = true;
    let store;
    try {
      store = readStore(copy, clock, threshold);
    } catch {
      reviewData = false;
      // Rule membership is also unknown without the store. Withhold cite-through for this project.
      store = { isRule: () => false, classify: () => 'unknown' };
    }
    const tally = measureStore(events, store, readers);
    if (!reviewData) {
      const unmeasured = tallies();
      for (const field of ['citeThrough', 'excluded', 'repeated']) tally[field] = unmeasured[field];
    }
    addTallies(pooled, tally);
    return { projectId: copy.projectId, telemetry, reviewData, ...publish(tally) };
  });
  return {
    available: projects.some(({ telemetry }) => telemetry.available),
    window,
    rules: RULES,
    dueThreshold: threshold,
    projects,
    pooled: publish(pooled),
  };
}

module.exports = { captureUseInputs };
