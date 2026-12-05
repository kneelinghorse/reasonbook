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
 * Next steps, mission notes and session summaries audited at 36% to 53% and are left out.
 */
const LABEL_RULE =
  'v2: v1 citations, strict plain mentions, evidence links, supersedes links, mission objectives';

// A marker goes before each "#" this module inserts, so the original text can be restored
// exactly: the production parser reads "#N" and never the plain form. It is U+FEFF, which the
// parser reads as white space: a marked list then still reads as one chain of ids.
const MARK = '\uFEFF';
// These two markers also restore exact text. FOLD keeps one wrapped list together for the sealed
// sentence reader. LOCAL gives its typed parser a boundary after an explicitly local qualifier.
const FOLD = MARK.repeat(2);
const LOCAL = `${MARK}—${MARK}`;
const UNIT =
  'ms|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|percent|' +
  'rows?|units?|pts?|bytes?|kb|mb|gb';
const KINDS = 'learnings?|decisions?|rulings?|lessons?|next[_ -]steps?|missions?|constraints?';
const COUNTED = `(?:${KINDS}|sessions?)`;
const COUNT_BEFORE = new RegExp(String.raw`\b${COUNTED}[ \t]+\d+[ \t]*,[ \t]*$`, 'i');
const COUNT_AFTER = new RegExp(String.raw`^\s*,\s*${COUNTED}\s+\d`, 'i');
const COUNT_HEADING = /\b(?:counts?|totals?|tally)\b[^.!?;\r\n]*:[ \t]*["“‘']?[ \t]*$/i;
const COUNT_EXAMPLE = /\b(?:count|tally) list[ \t]*\([ \t]*["“']?[ \t]*$/i;
const QUANTITY = new RegExp(String.raw`^(?:\.\d|\s*(?:%|[-–]\s*#?\d|→|->|(?:${UNIT})\b))`, 'i');
const UNIT_OR_VERB = /^\s*(?:points?\b|times\b|[a-z]{3,}s\s+(?:later|ago|earlier|apart)\b)/i;
const POINTS_AS_VERB = /^\s*points\s+(?:to(?!\s+spare\b)|towards?|at|out)\b/i;
const TIMES_AS_VERB =
  /^\s*times\s+(?:(?:the|this|that|our|all)\s+[a-z]|(?:each|every)\s+(?!(?:second|minute|hour|day|night|week|month|year)\b)[a-z])/i;
const EARLIER_OBJECT =
  /^\s*[a-z]{3,}s\s+earlier\s+(?!(?:than|that|this|the|in|on|at|from|during|before|today|yesterday)\b)[a-z]/i;
const APART_OBJECT = /^\s*[a-z]{3,}s\s+apart\s+(?:a|an|the|this|that|its|their)\s+[a-z]/i;
const CALENDAR_YEAR = '(?:19|20)\\d{2}';
const MONTH =
  'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|' +
  'aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const YEAR_QUALIFIER = String.raw`${CALENDAR_YEAR}\b(?!\.\d)(?=[ \t]*(?:[.,;!?)\n]|$)|[ \t]+(?:for|as|that|which|under|is|was|applies|holds|governs)\b)`;
const DATE_OF = new RegExp(
  String.raw`^\s*of\s+(?:${YEAR_QUALIFIER}|[1-9]\d?\s+(?:${MONTH})\b)`,
  'i'
);
const GAP = String.raw`[ \t]*(?:\r?\n[ \t]*)?`;
const POSSESSIVE = new RegExp(
  String.raw`\b(?:[\w-]+(?:['’]s|s['’])|its|their|his|her|whose)${GAP}$`,
  'i'
);
const LOCAL_POSSESSIVE = new RegExp(
  String.raw`\b(?:(?:(?:this|our|my)(?:\s+(?:own|local))?|the local)\s+(?:project|repo(?:sitory)?|store|sprint)|(?:last|current)\s+sprint|sprint[- ]?\d+|s\d+(?:-m\d+)?)['’]s${GAP}$`,
  'i'
);
const CONTRACTION = /\b(?:(it)|that|there|here|what)['’]s[ \t]*$/i;
const CLAUSE =
  /(?:^|[.!?;:,(\n][ \t]*|\b(?:that|because|whether|if|and|or|think|know|say|says|said)\s+)$/i;
const APPLICATION =
  /\b(?:appl(?:y|ies|ied|ying)|extend(?:s|ed|ing)?|adapt(?:s|ed|ing)?)\s+(?:(?:the|this|our|that)\s+)?$/i;
const APPLICATION_TARGET = /^\s*to\s+\d+\s+(?!(?:in|of|for|at|on|were|are|and|or)\b)[a-z]/i;
const SUBJECT_START = /(?:^|[.!?;:\n])[ \t]*$/;
const SUBJECT_DETERMINERS = /(?:\b(?:the|this|our|that|active|local|earlier)[ \t]+)*$/i;
const REPORTED_SUBJECT =
  /\b(?:the|this|our|that)\s+(?:note|text|report|plan|draft|document)\s+(?:says?|said|states?|stated|notes?|noted)(?:\s+that)?[ \t]+$/i;
const ONE_LINE = '[ \\t]+';
// Each separator can wrap once, without crossing a paragraph break.
const SPACE = String.raw`(?:${ONE_LINE}|[ \t]*\r?\n[ \t]*)`;
const COMMA = `${GAP},${GAP}`;
const JOIN = `(?:${COMMA}|${SPACE})(?:and|or)${SPACE}`;
const SEPARATOR = `(?:${JOIN}|${COMMA})`;
const SINGULAR = String.raw`(?:decision|ruling|learning|lesson)${ONE_LINE}[1-9]\d{1,4}\b`;
const NUMBER = String.raw`[1-9]\d{2,4}\b`;
const LIST = `${NUMBER}(?:${SEPARATOR}${NUMBER})+`;
const PLURAL = `(?:decisions|rulings|learnings|lessons)${SPACE}${LIST}`;
const MEMBER = `(?:${PLURAL}|${SINGULAR})`;
const FINAL_PLURAL = new RegExp(String.raw`\b${PLURAL}$`, 'i');
const YEAR_AFTER_LIST = new RegExp(`${JOIN}${NUMBER}(${COMMA}${CALENDAR_YEAR})$`, 'i');
const UNMATCHED_LIST_NUMBER = /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)#?\d/i;
const PLAIN = new RegExp(
  String.raw`\b(?=(?<group>${MEMBER}(?:${SEPARATOR}${MEMBER})*))\k<group>`,
  'gi'
);

// A named or pronominal possessive can name another project. The plain rule only overrides the
// production parser for an explicitly local possessive or a contraction introducing a reference.
function qualifier(before) {
  if (!POSSESSIVE.test(before)) return '';
  const local = LOCAL_POSSESSIVE.exec(before);
  if (local && !POSSESSIVE.test(before.slice(0, local.index))) return LOCAL;
  const contraction = CONTRACTION.exec(before);
  if (contraction && (!contraction[1] || CLAUSE.test(before.slice(0, contraction.index))))
    return LOCAL;
  return null;
}

// Words like "points" can be predicates of a local record or units after a quantity.
function unitBoundary(before, after) {
  if (!UNIT_OR_VERB.test(after)) return '';
  if (
    ![POINTS_AS_VERB, TIMES_AS_VERB, EARLIER_OBJECT, APART_OBJECT].some((verb) => verb.test(after))
  )
    return null;
  const head = before.replace(SUBJECT_DETERMINERS, '');
  const local = LOCAL_POSSESSIVE.exec(head);
  const clause = local ? head.slice(0, local.index) : head;
  if (REPORTED_SUBJECT.test(clause)) return LOCAL;
  return SUBJECT_START.test(clause) ? '' : null;
}

function endsInQuantity(before, after) {
  if (QUANTITY.test(after)) return true;
  if (/^\s*to\s+#?\d/i.test(after))
    return !APPLICATION.test(before) || !APPLICATION_TARGET.test(after);
  return /^\s*of\s+#?\d/i.test(after) && !DATE_OF.test(after);
}

/**
 * Give accepted plain mentions the "#" the production parser needs. Accepted: a singular type noun
 * before a number of two to five digits (with or without a repeated noun), or a plural noun
 * before a list of numbers of three to five digits. The whole list must read as references.
 * A text that already holds the marker is left alone.
 */
function markPlainMentions(text) {
  if (typeof text !== 'string' || text.includes(MARK)) return text;
  return text.replace(PLAIN, (span, _group, start) => {
    const before = text.slice(Math.max(0, start - 160), start);
    const after = text.slice(start + span.length);
    const boundary = qualifier(before);
    if (
      boundary === null ||
      COUNT_HEADING.test(before) ||
      COUNT_EXAMPLE.test(before) ||
      COUNT_BEFORE.test(before) ||
      COUNT_AFTER.test(after)
    )
      return span;
    const finalPlural = FINAL_PLURAL.test(span);
    if (finalPlural && UNMATCHED_LIST_NUMBER.test(after)) return span;
    const verbBoundary = unitBoundary(before, after);
    if (verbBoundary === null || endsInQuantity(before, after)) return span;
    // A final comma and year after a full conjunction belong to the surrounding prose.
    const year = (finalPlural && YEAR_AFTER_LIST.exec(span)?.[1]) || '';
    const cited = year ? span.slice(0, -year.length) : span;
    return (
      (boundary || verbBoundary) +
      cited.replace(/\b[1-9]\d{1,4}\b/g, `${MARK}#$&`).replaceAll('\n', FOLD) +
      year
    );
  });
}

// Every marker in a marked row is this module's. Its "#" goes with it, and so does the space that
// stands where a blanked "#" was, so that a masked text is as long as the row's own.
const unmark = (text) =>
  text
    .split(LOCAL)
    .join('')
    .split(FOLD)
    .join('\n')
    .split(`${MARK}#`)
    .join('')
    .split(`${MARK} `)
    .join('')
    .split(MARK)
    .join('');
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
  // whole: joined by a space, two sentences can pair their backticks and hide a citation. A citing
  // sentence without a full stop followed by another can still lose its boundary in that join.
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
