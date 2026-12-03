// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The v2 label rule of the recall report: today's labels plus four audited sources.
// ABOUTME: Wraps the sealed label builder unchanged; unit keys and text never leave scratch.

const { timeMs } = require('./retrieval-quality-fixture');

/**
 * v2 labels (s114-m02) are today's labels (v1) plus:
 * - plain mentions, "decision 1234" and "learnings 501 and 502", under the strict rule below;
 * - a decision's evidence links to earlier local decisions and learnings;
 * - supersedes links: the later decision is the citing row, the one it replaced is the positive;
 * - mission objectives, scored on search as well as at mission start.
 * The plain-mention rule as built was audited on one project's rows by one reader, on a seeded
 * sample: 20 of 20 labels at any age and 8 of 8 with a positive 30 or more days old name the
 * record. The planning probe's earlier form had 15 of 20 and 5 of 8. Next steps, mission notes and
 * session summaries audited at 36% to 53% and are left out.
 */
const LABEL_RULE =
  'v2: v1 citations, strict plain mentions, evidence links, supersedes links, mission objectives';

// A marker goes before each "#" this module inserts, so the original text can be restored
// exactly: the production parser reads "#N" and never the plain form. It is U+FEFF, which the
// parser reads as white space: a marked list then still reads as one chain of ids.
const MARK = '\uFEFF';
// A plain number is not a reference when it is a percentage, a decimal, a range ("12 to 14"), a
// ratio ("12 of 40"), a quantity with a unit of time or size, a quantity of anything "later" or
// "ago" ("30 commits later"), or an entry of a count list ("decision 5, learning 5").
const UNIT =
  'ms|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|times|percent|' +
  'rows?|units?|points?|pts?|bytes?|kb|mb|gb';
const KINDS = 'learnings?|decisions?|rulings?|lessons?|next[_ -]steps?|missions?|constraints?';
const COUNTED = `(?:${KINDS}|sessions?)`;
const NOT_AFTER = String.raw`(?!\d|\s*%|\.\d|\s*[-–]\s*#?\d|\s*(?:→|->|(?:of|to)\s+#?\d|(?:${UNIT})\b|[a-z]{3,}s\s+(?:later|ago)\b|,\s*${COUNTED}\s+\d))`;
// A reference qualified as another project's ("its decision 12", "Harbor's decision 12") is not
// ours; "it's decision 12" is. Neither is the entry after a counted one ("decision 66, learning 12").
const NOT_BEFORE = String.raw`(?<!\b(?:its|their|his|her|whose)\s+)(?<!(?<!\b(?:it|that|there|here|what))['’]s\s+)(?<!\b${COUNTED}\s+\d+\s*,\s*)`;
// The number follows its noun on the same line: after a line break the parser reads a bare id.
const SINGULAR = new RegExp(
  NOT_BEFORE + String.raw`\b(decision|ruling|learning|lesson)([ \t]+)([1-9]\d{1,4})\b` + NOT_AFTER,
  'gi'
);
const NUMBER = String.raw`[1-9]\d{2,4}`;
// A list stays on its noun's line: a marker at the start of a line would be trimmed away by the
// label builder, leaving its "#" in the query. The lookahead takes the whole list or none of it,
// so a list that ends as a quantity ("501, 502 and 503 units") is not marked in part.
const LIST = String.raw`${NUMBER}(?:(?:[ \t]*,[ \t]*(?:and[ \t]+|or[ \t]+)?|[ \t]+(?:and|or)[ \t]+)${NUMBER})+`;
const PLURAL = new RegExp(
  NOT_BEFORE +
    String.raw`\b(decisions|rulings|learnings|lessons)([ \t]+)(?=(${LIST}))\3\b` +
    NOT_AFTER,
  'gi'
);

/**
 * Give accepted plain mentions the "#" the production parser needs. Accepted: a singular type noun
 * before a number of two to five digits, or a plural noun before a list of numbers of three to
 * five digits. A text that already holds the marker is left alone.
 */
function markPlainMentions(text) {
  if (typeof text !== 'string' || text.includes(MARK)) return text;
  return text
    .replace(
      PLURAL,
      (_, noun, gap, list) => noun + gap + list.replace(new RegExp(NUMBER, 'g'), `${MARK}#$&`)
    )
    .replace(SINGULAR, (_, noun, gap, id) => `${noun}${gap}${MARK}#${id}`);
}

// Every marker in a marked row is this module's. Its "#" goes with it, and so does the space that
// stands where a blanked "#" was, so that a masked text is as long as the row's own.
const unmark = (text) =>
  text.split(`${MARK}#`).join('').split(`${MARK} `).join('').split(MARK).join('');
const typed = (kind, id) => `${kind === 'learning' ? 'l' : 'd'}:${id}`;
const TEXT_FIELDS = {
  decisions: ['decision_text', 'context_text', 'alternatives', 'consequences', 'deciders'],
  learnings: ['content'],
  missions: ['objective', 'success_criteria'],
};

/** Evidence and supersedes links of local decisions: citing decision id -> typed target ids. */
function linkPositives(corpus) {
  const time = new Map([
    ...corpus.decisions.map((row) => [`d:${row.id}`, timeMs(row.created_at)]),
    ...corpus.learnings.map((row) => [`l:${row.id}`, timeMs(row.created_at)]),
  ]);
  const links = { evidence: new Map(), supersedes: new Map() };
  const add = (source, citing, target) => {
    const [from, to] = [time.get(`d:${citing}`), time.get(target)];
    // The target is a local row with a known time, strictly earlier than the citing decision.
    if (!Number.isFinite(from) || !Number.isFinite(to) || !(to < from)) return;
    if (!links[source].has(citing)) links[source].set(citing, new Set());
    links[source].get(citing).add(target);
  };
  for (const row of corpus.decisions) {
    let entries = [];
    try {
      entries = JSON.parse(row.evidence ?? '[]');
    } catch {
      /* Evidence that is not JSON names no row. */
    }
    for (const entry of Array.isArray(entries) ? entries : []) {
      const kind = entry?.type === 'decision' || entry?.type === 'learning' ? entry.type : null;
      if (kind && /^[1-9]\d*$/.test(String(entry.id)))
        add('evidence', row.id, typed(kind, Number(entry.id)));
    }
    if (row.superseded_by != null) add('supersedes', row.superseded_by, `d:${row.id}`);
  }
  return links;
}

/**
 * Build the v2 queries from a corpus, the build whose parser labels it, and that build's v1
 * labels (`fixedLabels`' answer for the same corpus). Each query is one citing row:
 * { id, kind, rowId, cutoff, full, cite, masked, positiveIds, textCited, supersedesOnly }.
 * `cite` and `masked` are null, and `textCited` empty, for a row whose positives come only from
 * links: such units have no citing sentence. `supersedesOnly` lists the positives no other
 * source names; they are superseded at the close clock by construction.
 */
function v2Labels(corpus, source, v1, fixedLabels) {
  const { citationSpans } = source.moduleAt('tools/rbook/decision-citations');
  const extractor = source.moduleAt('tools/rbook/record-link-extractor');
  // A row whose own text already holds the marker is labelled as it stands, so that restoring a
  // marked row's text is exact: every marker in it is then one this module inserted.
  const untouched = new Set();
  const kindOf = { decisions: 'decision', learnings: 'learning', missions: 'mission' };
  const mark = (table) =>
    corpus[table].map((row) => {
      const fields = TEXT_FIELDS[table];
      if (fields.some((key) => typeof row[key] === 'string' && row[key].includes(MARK))) {
        untouched.add(`${kindOf[table]}:${row.id}`);
        return row;
      }
      return {
        ...row,
        ...Object.fromEntries(fields.map((key) => [key, markPlainMentions(row[key])])),
      };
    });
  const marked = fixedLabels(
    {
      ...corpus,
      decisions: mark('decisions'),
      learnings: mark('learnings'),
      missions: mark('missions'),
    },
    source
  );
  const restore = (text, id) => (untouched.has(id) ? text : unmark(text));
  // The label builder read each citing sentence by itself, and the mask reads them so as well as
  // whole: joined by a space, two sentences can pair their backticks and hide a citation. Not
  // covered: two citing sentences that both end without a full stop cannot be told apart again.
  const blank = (text, id) => {
    const sentences = [...text.matchAll(/[^.!?\n]+(?:[.!?]|$)/g)].flatMap((sentence) =>
      citationSpans(sentence[0]).map(({ start, end }) => ({
        start: sentence.index + start,
        end: sentence.index + end,
      }))
    );
    let out = text;
    for (const { start, end } of [...citationSpans(text), ...sentences])
      out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end);
    return restore(out, id);
  };
  const queries = new Map(
    marked.queries.map((query) => [
      query.id,
      {
        ...query,
        full: restore(query.full, query.id),
        cite: restore(query.cite, query.id),
        masked: blank(query.cite, query.id),
        positiveIds: new Set(query.positiveIds),
        textCited: new Set(query.positiveIds),
      },
    ])
  );
  const sources = { v1: new Map(), plain: new Map() };
  for (const [id, { positiveIds }] of queries) sources.plain.set(id, new Set(positiveIds));
  // v1 is a subset of v2 by construction: its rows and positives are added whatever the marked
  // text did to the parser's reading.
  for (const query of v1.queries) {
    sources.v1.set(query.id, new Set(query.positiveIds));
    const mine = queries.get(query.id);
    if (!mine) {
      queries.set(query.id, {
        ...query,
        masked: blank(query.cite, query.id),
        positiveIds: new Set(query.positiveIds),
        textCited: new Set(query.positiveIds),
      });
      continue;
    }
    for (const positive of query.positiveIds) {
      mine.positiveIds.add(positive);
      mine.textCited.add(positive);
    }
  }
  const links = linkPositives(corpus);
  const rows = new Map(corpus.decisions.map((row) => [row.id, row]));
  for (const [name, byCiting] of Object.entries(links)) {
    sources[name] = new Map();
    for (const [citing, targets] of byCiting) {
      const id = `decision:${citing}`;
      sources[name].set(id, targets);
      if (!queries.has(id)) {
        const row = rows.get(citing);
        queries.set(id, {
          id,
          kind: 'decision',
          rowId: citing,
          cutoff: timeMs(row.created_at),
          full: extractor.canonicalRecordFields('decision', row).join('\n'),
          cite: null,
          masked: null,
          positiveIds: new Set(),
          textCited: new Set(),
        });
      }
      for (const target of targets) queries.get(id).positiveIds.add(target);
    }
  }
  const ordered = [...queries.values()]
    .sort((a, b) => a.cutoff - b.cutoff || (a.id < b.id ? -1 : 1))
    .map((query) => ({
      ...query,
      positiveIds: [...query.positiveIds].sort(),
      textCited: [...query.textCited].sort(),
      supersedesOnly: [...query.positiveIds]
        .filter(
          (positive) =>
            sources.supersedes.get(query.id)?.has(positive) &&
            !query.textCited.has(positive) &&
            !sources.evidence.get(query.id)?.has(positive)
        )
        .sort(),
    }));
  const counted = (name) => {
    const pairs = [...sources[name]].flatMap(([id, positives]) =>
      [...positives].map((positive) => [id, positive])
    );
    return { rows: sources[name].size, positives: pairs.length };
  };
  return {
    rule: LABEL_RULE,
    queries: ordered,
    counts: {
      rows: ordered.length,
      positives: ordered.reduce((sum, { positiveIds }) => sum + positiveIds.length, 0),
      // What each source names by itself; the sources overlap, so these do not add up.
      sources: {
        v1: counted('v1'),
        textWithPlainMentions: counted('plain'),
        evidence: counted('evidence'),
        supersedes: counted('supersedes'),
        missionObjectives: {
          rows: ordered.filter(({ kind }) => kind === 'mission').length,
          positives: ordered
            .filter(({ kind }) => kind === 'mission')
            .reduce((sum, { positiveIds }) => sum + positiveIds.length, 0),
        },
      },
    },
  };
}

/**
 * The corpus as an earlier measurement saw it: rows created after the cut-off are left out, and a
 * mission started after it is not yet started. A row whose creation time is unknown stays; the
 * labels count such rows apart.
 */
function untilCutoff(corpus, cutoffMs) {
  if (!Number.isFinite(cutoffMs)) return corpus;
  const keep = (row) => !(timeMs(row.created_at) > cutoffMs);
  const inventory = Object.entries(corpus.collisionInventory);
  return {
    ...corpus,
    decisions: corpus.decisions.filter(keep),
    learnings: corpus.learnings.filter(keep),
    missions: corpus.missions
      .filter(keep)
      .map((row) => (timeMs(row.started_at) > cutoffMs ? { ...row, started_at: null } : row)),
    collisionInventory: Object.fromEntries(inventory.map(([k, rows]) => [k, rows.filter(keep)])),
  };
}

module.exports = { LABEL_RULE, MARK, markPlainMentions, linkPositives, untilCutoff, v2Labels };
