// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Scores the recall report's v2 cells at the citing time and again at the close clock.
// ABOUTME: Unit keys and per-positive flags stay in scratch until the report reduces them.

const { createSlice, stateAt, timeMs } = require('./retrieval-quality-fixture');

const dayMs = 86_400_000;
/**
 * The v2 cells. `sentence` is the citing sentence and `masked` the same sentence with every
 * citation span blanked: the nearest cell to a search an agent types, since a real query does not
 * hold the id of the record it is looking for.
 */
const CELLS = [
  { name: 'fullTop10', text: 'full', limit: 10 },
  { name: 'fullTop5', text: 'full', limit: 5 },
  { name: 'sentenceTop10', text: 'cite', limit: 10 },
  { name: 'sentenceTop5', text: 'cite', limit: 5 },
  { name: 'maskedSentenceTop5', text: 'masked', limit: 5 },
];
const MISSION_OBJECTIVE_CELL = 'missionObjectiveR5';
/** The cells searched again at the close clock, on the store as it stood then. */
const REPLAY_CELLS = CELLS.filter(({ name }) => ['fullTop10', 'maskedSentenceTop5'].includes(name));
const TYPES = [
  ['decision', 'd:'],
  ['learning', 'l:'],
];

/** Rows of the target type a default search could return from a filled slice. */
function eligibleRows(slice, type) {
  const table = type === 'decision' ? 'strategic_decisions' : 'learnings';
  return slice.db
    .prepare(`SELECT COUNT(*) FROM ${table} WHERE status IS NULL OR status <> 'superseded'`)
    .pluck()
    .get();
}

/**
 * What the close-clock replay has that the citing time did not, counted so the report can name it
 * beside the replay's figures. `v1Queries` are the citations the production parser reads, which
 * are the only ones the stored links and the search's citation arm follow.
 * - `citedWithPositive`: units whose citing row is cited, in the text of a later row of the
 *   unit's own target type, together with one of the unit's positives. That later row stays in
 *   the replay's store; when the search starts from it, its citation leads straight to the
 *   positive. An upper bound: a later row that is itself superseded at the close clock is counted.
 * - `bareLinksToCitingRows`: positives that the citing row's text also names by a bare "#N", and
 *   whose target is itself a citing row. In that row's own replay the bare id no longer finds
 *   its target. `sharingAnId` counts those whose number another kind's row also holds: an upper
 *   bound on the bare ids that can resolve to that other row in the replay, which happens only
 *   where the other row is earlier than the row holding the bare id. A bare id that was
 *   ambiguous when written, in a row no typed citation labelled, is not counted.
 * - `supersedesOnlyPositives`: positives known only from a supersedes link. They are superseded
 *   at the close clock by construction, so the replay leaves them out.
 */
function replayCaveats(corpus, queries, citationCandidates, v1Queries) {
  const citing = new Map(queries.map((query) => [query.id, query]));
  const typedRow = (typed) =>
    `${typed.startsWith('d:') ? 'decision' : 'learning'}:${typed.slice(2)}`;
  // Later decisions and learnings whose text cites a citing row, with what else it cites.
  const citedBy = new Map();
  for (const later of v1Queries) {
    if (later.kind === 'mission') continue;
    for (const positive of later.positiveIds) {
      const row = typedRow(positive);
      if (!citing.has(row)) continue;
      if (!citedBy.has(row)) citedBy.set(row, []);
      citedBy.get(row).push({ kind: later.kind, cited: new Set(later.positiveIds) });
    }
  }
  let citedWithPositive = 0;
  let supersedesOnlyPositives = 0;
  for (const query of queries) {
    supersedesOnlyPositives += query.supersedesOnly.length;
    for (const [type, prefix] of TYPES) {
      const positives = query.positiveIds.filter((id) => id.startsWith(prefix));
      if (!positives.length) continue;
      const shared = (citedBy.get(query.id) ?? []).some(
        ({ kind, cited }) => kind === type && positives.some((positive) => cited.has(positive))
      );
      citedWithPositive += Number(shared);
    }
  }
  const otherKinds = (kind, id) =>
    Object.entries(corpus.collisionInventory).some(
      ([table, rows]) =>
        table !== (kind === 'decision' ? 'strategic_decisions' : 'learnings') &&
        rows.some((row) => row.id === id)
    );
  const texts = new Map([
    ...corpus.decisions.map((row) => [`decision:${row.id}`, row]),
    ...corpus.learnings.map((row) => [`learning:${row.id}`, row]),
  ]);
  let bareLinksToCitingRows = 0;
  let sharingAnId = 0;
  for (const query of queries) {
    const row = texts.get(query.id);
    if (!row) continue;
    const bare = new Set(
      citationCandidates(query.full)
        .filter(({ prefix }) => prefix === null)
        .map(({ id }) => id)
    );
    for (const positive of query.positiveIds) {
      const id = Number(positive.slice(2));
      const target = typedRow(positive);
      if (!bare.has(id) || !citing.has(target)) continue;
      bareLinksToCitingRows++;
      sharingAnId += Number(otherKinds(target.split(':')[0], id));
    }
  }
  return { citedWithPositive, bareLinksToCitingRows, sharingAnId, supersedesOnlyPositives };
}

/**
 * Score one build on the v2 queries of one shard. For each unit (a citing row and a target type)
 * it returns, per positive, its age and whether it was superseded at each clock, and per cell
 * whether it was found. A sentence cell is null for a unit with no citing sentence. `inspect`, if
 * given, is called with each query's replay store before it is searched.
 */
async function measureCells(
  source,
  corpus,
  queries,
  { clockMs, shard = { index: 0, count: 1 }, inspect }
) {
  const rows = {
    'd:': new Map(corpus.decisions.map((row) => [row.id, row])),
    'l:': new Map(corpus.learnings.map((row) => [row.id, row])),
  };
  const sprints = new Map(corpus.sprints.map((row) => [row.id, row]));
  const missions = new Map(corpus.missions.map((row) => [row.id, row]));
  const rowOf = (typed) => rows[typed.slice(0, 2)].get(Number(typed.slice(2)));
  const supersededAt = (typed, clock) =>
    stateAt(rowOf(typed), clock, rows['d:'], sprints).status === 'superseded';
  const ageAt = (typed, clock) => (clock - timeMs(rowOf(typed).created_at)) / dayMs;
  const slice = await createSlice(source, corpus, true);
  const read = async (fn) => (await source.captureToolCall('read', fn)).value;
  const search = async (text, type, limit) =>
    (
      await read(() =>
        new source.HybridRetriever(slice.client).search(text, {
          types: [type],
          limit,
          citationRecall: true,
          expandGraph: true,
        })
      )
    ).map(({ type: kind, id }) => `${kind === 'learning' ? 'l' : 'd'}:${id}`);
  const originalNow = Date.now;
  const units = [];
  try {
    for (const [order, query] of queries.entries()) {
      if (order % shard.count !== shard.index) continue;
      const mine = TYPES.flatMap(([type, prefix]) => {
        const positives = query.positiveIds.filter((id) => id.startsWith(prefix));
        if (!positives.length) return [];
        return [
          {
            id: JSON.stringify([query.id, type]),
            order,
            type,
            positives,
            sentence: positives.some((id) => query.textCited.includes(id)),
            ageDays: positives.map((id) => ageAt(id, query.cutoff)),
            superseded: positives.map((id) => supersededAt(id, query.cutoff)),
            replayAgeDays: positives.map((id) => ageAt(id, clockMs)),
            replaySuperseded: positives.map((id) => supersededAt(id, clockMs)),
            cells: {},
            replay: {},
          },
        ];
      });
      const score = async (unit, cells, target) => {
        for (const { name, text, limit } of cells) {
          if (text !== 'full' && !unit.sentence) {
            target[name] = null;
            continue;
          }
          const retrieved = new Set(await search(query[text], unit.type, limit));
          target[name] = unit.positives.map((id) => retrieved.has(id));
        }
      };
      slice.fill(query);
      Date.now = () => query.cutoff;
      for (const unit of mine) await score(unit, CELLS, unit.cells);
      if (query.kind === 'mission') {
        const unit = mine.find(({ type }) => type === 'decision');
        if (unit) {
          const { objective, success_criteria } = missions.get(query.rowId);
          const text = source.buildMissionSearchText(objective, success_criteria);
          const rows = await read(() => source.findRelevantDecisions(slice.client, text));
          const retrieved = new Set(rows.map(({ id }) => `d:${id}`));
          unit.cells[MISSION_OBJECTIVE_CELL] = unit.positives.map((id) => retrieved.has(id));
          unit.eligibleRows = eligibleRows(slice, 'decision');
        }
      }
      // The same question on the store as it stood at the close clock, the citing row removed.
      slice.fill({ ...query, cutoff: clockMs });
      inspect?.({ query, slice });
      Date.now = () => clockMs;
      for (const unit of mine) await score(unit, REPLAY_CELLS, unit.replay);
      Date.now = originalNow;
      units.push(
        ...mine.map(({ positives, type, ...unit }) => ({ ...unit, labelled: positives.length }))
      );
    }
  } finally {
    Date.now = originalNow;
    slice.close();
  }
  return units;
}

module.exports = {
  CELLS,
  MISSION_OBJECTIVE_CELL,
  REPLAY_CELLS,
  eligibleRows,
  measureCells,
  replayCaveats,
};
