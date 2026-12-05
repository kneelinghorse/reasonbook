// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The recall report's v2 label rule adds four audited sources without losing a v1 label.
// ABOUTME: Pins what a plain mention is, since a loose rule would score numbers that cite nothing.
import * as citations from '../../src/tools/rbook/decision-citations';
import * as extractor from '../../src/tools/rbook/record-link-extractor';

const { fixedLabels } = require('../../scripts/recall-quality-retrieval');
const {
  MARK,
  linkPositives,
  markPlainMentions,
  untilCutoff,
  v2Labels,
} = require('../../scripts/recall-quality-labels');

const source = {
  moduleAt: (name: string) => (name.endsWith('decision-citations') ? citations : extractor),
};
const marked = (text: string): string =>
  markPlainMentions(text).split(`${MARK}—${MARK}`).join('').split(MARK).join('');

describe('what counts as a plain mention', () => {
  it('accepts a singular type noun before a number of two to five digits', () => {
    expect(marked('This builds on decision 1267 and lesson 42.')).toBe(
      'This builds on decision #1267 and lesson #42.'
    );
    expect(marked('See Learning 712 and ruling 15')).toBe('See Learning #712 and ruling #15');
    // "to" and "of" make a range or a ratio only before a number, and a verb is not a unit.
    expect(marked('Apply decision 1234 to the archive.')).toBe(
      'Apply decision #1234 to the archive.'
    );
    expect(marked('decision 1234 of sprint 12 calls for a review')).toBe(
      'decision #1234 of sprint 12 calls for a review'
    );
    // A verb is not a unit, and "earlier" or "old" after a verb is not a quantity.
    expect(marked('Decision 1234 calls for a review')).toBe('Decision #1234 calls for a review');
    expect(marked('decision 1234 supersedes earlier rulings')).toBe(
      'decision #1234 supersedes earlier rulings'
    );
    expect(marked('decision 1234 covers old rows')).toBe('decision #1234 covers old rows');
    // "It's" is not a possessive.
    expect(marked('it’s decision 1234 that holds')).toBe('it’s decision #1234 that holds');
    expect(marked("that's learning 712 again")).toBe("that's learning #712 again");
    expect(marked("there's decision 1234, here's decision 1235 and what's decision 1236")).toBe(
      "there's decision #1234, here's decision #1235 and what's decision #1236"
    );
  });

  it('accepts a plural noun before a list of numbers of three to five digits', () => {
    expect(marked('decisions 1917, 1918 and 1919 stand')).toBe(
      'decisions #1917, #1918 and #1919 stand'
    );
    expect(marked('learnings 501 or 502')).toBe('learnings #501 or #502');
  });

  it('retains every explicit member of a list with multiple conjunctions', () => {
    expect(marked('See decisions 501 and 502 and 503 for the rule.')).toBe(
      'See decisions #501 and #502 and #503 for the rule.'
    );
    expect(marked('See decisions 501 and 502, 503 as well.')).toBe(
      'See decisions #501 and #502, #503 as well.'
    );
  });

  it.each([
    ['a single digit', 'see decision 7 for the reason'],
    ['a percentage', 'a decision 45% of runs reach'],
    ['a decimal', 'learning 12.5 was the score'],
    ['a range', 'decision 12-14 hours of work'],
    ['a range with a dash', 'decisions 120 – 140 were archived'],
    ['a range in words', 'decision 12 to 14 were merged'],
    ['a count list', 'counts at close: decision 66, learning 12, next step 40'],
    ['the last entry of a count list', 'counts at close: decision 66, learning 12.'],
    ['a count list of plural nouns', 'the close archived decisions 660 and 12, learnings 120'],
    ['a number followed by a unit word', 'a decision 19 minutes later'],
    ['a quantity of rows', 'each decision 250 rows long'],
    ['a unit of time with no other sign of a quantity', 'they made that decision 19 minutes in'],
    ['a unit of size with no other sign of a quantity', 'a decision 250 rows wide'],
    ['a quantity of anything, some time later', 'we reverted that decision 30 commits later'],
    ['a quantity of anything, some time ago', 'we took that decision 30 commits ago'],
    ['a ratio', 'decision 12 of 40'],
    ['a number on the next line', 'this follows decision\n1234 as written'],
    ['a list of quantities', 'decisions 501, 502 and 503 units'],
    ['an arrow', 'decision 12 -> 14 was renumbered'],
    ['an arrow sign', 'decision 12 → 14 was renumbered'],
    ['a plural noun before one number', 'decisions 1917 stand'],
    ['a plural noun before two-digit numbers', 'learnings 12 and 13'],
    ['another project’s reference', 'the other project keeps its decision 12'],
    ['a possessive before the noun', 'the neighbour’s decision 1841 differs'],
    ['a possessive with a plain apostrophe', "Harbor's learning 55 says so"],
    // The name ends in "it", which is not the word "it".
    ['a possessive of a name that ends like a contraction', "Summit's decision 1841 differs"],
    ['a list whose last number runs into a word', 'decisions 501 and 502nd'],
    ['a number of six digits', 'decision 123456 was cited'],
    ['a number that runs on', 'decision 12345678'],
    ['a plural list with a six-digit number', 'decisions 1917 and 123456'],
  ])('rejects %s', (_name, text) => {
    expect(markPlainMentions(text)).toBe(text);
  });

  it('leaves a text that already holds the marker alone, so restoring it stays exact', () => {
    const odd = `decision 1267 ${MARK} and decision 1268`;
    expect(markPlainMentions(odd)).toBe(odd);
    expect(markPlainMentions(null)).toBeNull();
  });
});

// The positive IDs in these examples were adjudicated before changing the rule for next step 1007.
// The neighboring cases separate each intended reference from its lookalike quantity or attribution.
it.each<[string, string, number[]]>([
  ['commits earlier', 'We made that decision 30 commits earlier.', []],
  ['commits apart', 'We made each decision 40 commits apart.', []],
  [
    'reference before adjacent commit prose',
    'We cited decision 1234. Commits earlier had omitted it.',
    [1234],
  ],
  ['possessive typo', "The other project published it's decision 1234.", []],
  ['curly possessive typo', 'The other project changed it’s decision 1234 again.', []],
  ['clause-initial contraction', "It's decision 1234 that holds.", [1234]],
  ['embedded contraction', 'I think it’s decision 1234 that holds.', [1234]],
  ['points as a verb', 'Decision 1234 points to the archive.', [1234]],
  ['points as a unit', 'That cost the decision 30 points.', []],
  ['times as a verb', 'Decision 1234 times each lookup.', [1234]],
  ['times as a unit', 'We overturned the decision 30 times before release.', []],
  ['numeric argument to a cited decision', 'Apply decision 1234 to 14 stores.', [1234]],
  ['range after to', 'Decision 12 to 14 were reviewed.', []],
  ['range with a unit', 'We deferred the decision 12 to 14 days.', []],
  ['calendar year after of', 'See decision 1234 of 2026 for the rule.', [1234]],
  ['calendar date after of', 'Learning 712 of 2 May gives the reason.', [712]],
  ['ratio after of', 'We kept decision 12 of 40 candidates.', []],
  [
    'repeated noun list',
    'Decision 1541, decision 1582 and decision 1613 apply.',
    [1541, 1582, 1613],
  ],
  [
    'repeated mixed list',
    'See decision 1541, learning 712, and decision 1613 for the reason.',
    [1541, 712, 1613],
  ],
  ['same-noun count list', 'Counts at close: decision 66, decision 12 and decision 40.', []],
  ['mixed count list', 'Counts at close: decision 66, learning 12 and decision 40.', []],
  ['example of a count list', 'Reject entries of a count list ("decision 66, learning 12").', []],
  [
    'record cited in a quote',
    'We saved the note “decision 1541, learning 712 and decision 1613 still apply”.',
    [1541, 712, 1613],
  ],
  ['local project possessive', 'This project’s decision 1234 stands.', [1234]],
  ['local sprint possessive', "See sprint 115's decision 1234 for the rule.", [1234]],
  ['foreign possessive', 'The other project’s decision 1234 differs.', []],
  [
    'foreign plural possessive',
    'Both maintainers cited the other projects’ decisions 1541 and 1582.',
    [],
  ],
  ['multiline list', 'See decisions 1541, 1582 and\n1613 for the reasons.', [1541, 1582, 1613]],
  [
    'multiline list after noun',
    'See decisions\n1541, 1582 and 1613 for the reasons.',
    [1541, 1582, 1613],
  ],
  ['multiline quantity list', 'We enlarged decisions 501, 502 and\n503 units.', []],
  ['unclosed list across paragraphs', 'Decisions 1541, 1582 and\n\n1613 units were counted.', []],
  ['trailing comma year', 'See decisions 1541, 1582 and 1613, 2026.', [1541, 1582, 1613]],
  ['explicit year-like decision ID', 'See decisions 1541, 1582, and 2026.', [1541, 1582, 2026]],
  [
    'comma-only year-like decision ID',
    'See decisions 1541, 1582, 2026 for the rules.',
    [1541, 1582, 2026],
  ],
])('adjudicates %s', (_name, input, ids) => {
  const actual = [...markPlainMentions(input).matchAll(new RegExp(`${MARK}#(\\d+)`, 'g'))].map(
    (match) => Number(match[1])
  );
  expect(actual).toEqual(ids);
});

it.each(['See decision 12 of 2026 candidates.', 'Apply decision 12 to 14 in the set.'])(
  'keeps a numeric connector as a count when its suffix resolves the reading: %s',
  (input) => {
    expect(markPlainMentions(input)).toBe(input);
  }
);

it.each([
  'The note gives the decision 30 points to get through review.',
  'The note says the decision 30 points to spare had the higher total.',
  'This project’s decision 30 points short lost the vote.',
  'The note says the decision 30 times each day.',
  'This project’s decision 30 times each day was reversed.',
  'We reached this project’s decision 30 commits earlier that week.',
  'We made the decision 40 commits apart from the release.',
  'Counts at close: decision 1234, learnings 712 and 713.',
  'Counts at close: “decision 1234, learnings 712 and 713.”',
  'Reject entries of a count list ("decision 66, learning 12").',
  'Reject entries of a count list (“decision 1234, learnings 712 and 713”).',
])('excludes a quantity even in citation-like prose: %s', (input) => {
  expect(markPlainMentions(input)).toBe(input);
});

const before = new Date(Date.now() - 7_200_000).toISOString();
const middle = new Date(Date.now() - 3_600_000).toISOString();
const after = new Date().toISOString();
const decision = (id: number, decision_text: string, created_at: string, extra = {}) => ({
  id,
  decision_text,
  created_at,
  context_text: null,
  alternatives: null,
  consequences: null,
  deciders: null,
  sprint_id: null,
  superseded_by: null,
  evidence: null,
  project_id: 'fixture',
  status: 'active',
  ...extra,
});
const learning = (id: number, content: string, created_at: string) => ({
  id,
  content,
  created_at,
  sprint_id: null,
  project_id: 'fixture',
  status: 'active',
});

function corpusOf(decisions: object[], learnings: object[] = [], missions: object[] = []) {
  return {
    projectId: 'fixture',
    decisions,
    learnings,
    missions,
    sprints: [],
    collisionInventory: {
      strategic_decisions: decisions,
      learnings,
      constraints: [],
      next_steps: [],
      agent_feedback: [],
    },
  };
}

interface Query {
  id: string;
  kind: string;
  full: string;
  cite: string | null;
  masked: string | null;
  positiveIds: string[];
  textCited: string[];
  supersedesOnly: string[];
}
const build = (corpus: ReturnType<typeof corpusOf>) => {
  const v1 = fixedLabels(corpus, source);
  return { v1, v2: v2Labels(corpus, source, v1, fixedLabels) };
};
const byId = (queries: Query[], id: string): Query => {
  const query = queries.find((candidate) => candidate.id === id);
  if (!query) throw new Error(`No query ${id}`);
  return query;
};

it('keeps every v1 row and positive, and adds the plain mentions the parser cannot read', () => {
  const corpus = corpusOf(
    [
      decision(11, 'Set the backup retention', before),
      decision(12, 'Choose the checksum', before),
      decision(13, 'Keep both. This follows decision #11. It also restates decision 12.', after),
      decision(14, 'A plain mention alone: see decision 11 for the reason.', after),
    ],
    [learning(21, 'Backups need a restore drill', before)]
  );
  const { v1, v2 } = build(corpus);
  expect(v1.queries.map(({ id, positiveIds }: Query) => [id, positiveIds])).toEqual([
    ['decision:13', ['d:11']],
  ]);
  for (const query of v1.queries as Query[]) {
    const wider = byId(v2.queries, query.id);
    expect(wider.positiveIds).toEqual(expect.arrayContaining(query.positiveIds));
    expect(wider.full).toBe(query.full);
  }
  expect(byId(v2.queries, 'decision:13').positiveIds).toEqual(['d:11', 'd:12']);
  expect(byId(v2.queries, 'decision:14')).toMatchObject({
    positiveIds: ['d:11'],
    textCited: ['d:11'],
    // The query is the row's own text, never the text with the inserted "#".
    full: 'A plain mention alone: see decision 11 for the reason.',
    cite: 'A plain mention alone: see decision 11 for the reason.',
  });
  expect(JSON.stringify(v2.queries)).not.toContain(MARK);
  expect(v2.rule).toMatch(/^v2: /);
});

it('keeps a v1 label that the marked reading of the same row would lose', () => {
  // Marking a plain mention changes how the parser reads the rest of the row, in two ways here.
  const corpus = corpusOf(
    [
      decision(11, 'Set the backup retention', before),
      decision(12, 'Choose the checksum', before),
      // Decision 50 has no known time. Once it reads as a citation, the label builder cannot
      // place any decision this row names, and drops the row.
      decision(50, 'A row of unknown time', ''),
      decision(13, 'This follows decision #11. See also decision 50.', after),
      // "#30" is learning 30. After "decision #12;" the parser's chain rule reads it as a decision.
      decision(14, 'This follows decision 12; #30 says why.', after),
    ],
    [learning(30, 'Backups need a restore drill', before)]
  );
  const { v1, v2 } = build(corpus);
  expect(v1.queries.map(({ id, positiveIds }: Query) => [id, positiveIds])).toEqual([
    ['decision:13', ['d:11']],
    ['decision:14', ['l:30']],
  ]);
  expect(byId(v2.queries, 'decision:13')).toMatchObject({
    positiveIds: ['d:11'],
    textCited: ['d:11'],
    cite: 'This follows decision #11.',
  });
  expect(byId(v2.queries, 'decision:14')).toMatchObject({
    positiveIds: ['d:12', 'l:30'],
    textCited: ['d:12', 'l:30'],
  });
  expect(v2.counts.sources.v1).toEqual({ rows: 2, positives: 2 });
});

it('labels every number of a long plural list', () => {
  // The parser reads a list as one chain. A marker it did not read as space would break the
  // chain, and it gives up on a number that is more than four words from its noun.
  const ids = [1917, 1918, 1919, 1920, 1921, 1922, 1923];
  const corpus = corpusOf([
    ...ids.map((id) => decision(id, `Choice ${id}`, before)),
    decision(2000, 'This follows decisions 1917, 1918, 1919, 1920, 1921, 1922 and 1923.', after),
  ]);
  expect(byId(build(corpus).v2.queries, 'decision:2000').positiveIds).toEqual(
    ids.map((id) => `d:${id}`)
  );
});

it('labels and masks every number of a hard-wrapped list while restoring its own text', () => {
  // A continuation line must inherit the type of the list, even with a colliding learning ID.
  const ids = [1917, 1918, 1919];
  const text = 'This follows decisions 1917, 1918 and\r\n  1919 as ratified.';
  const corpus = corpusOf(
    [...ids.map((id) => decision(id, `Choice ${id}`, before)), decision(2000, text, after)],
    [learning(1919, 'A colliding learning', before)]
  );
  const query = byId(build(corpus).v2.queries, 'decision:2000');
  expect(query.positiveIds).toEqual(ids.map((id) => `d:${id}`));
  expect(query).toMatchObject({ full: text, cite: text });
  expect(query.masked).toBe('This follows decisions     ,      and\r\n       as ratified.');
});

it('carries local possessives, contractions and repeated types through the production reader', () => {
  const text =
    'It’s decision 1541. This project’s decision 1582, learning 712 and decision 1613 apply.';
  const corpus = corpusOf(
    [1541, 1582, 1613]
      .map((id) => decision(id, `Choice ${id}`, before))
      .concat(decision(2000, text, after)),
    [learning(712, 'A different target type', before)]
  );
  const query = byId(build(corpus).v2.queries, 'decision:2000');
  expect(query.textCited).toEqual(['d:1541', 'd:1582', 'd:1613', 'l:712']);
  expect(query).toMatchObject({ full: text, cite: text.replace('. ', '.  ') });
  expect(query.masked).toBe(
    'It’s decision     .  This project’s decision     , learning     and decision      apply.'
  );
});

it.each<[string, string[]]>([
  ['This project’s decision 1234 points to the appendix.', ['d:1234']],
  ['The note says decision 1234 points to the appendix.', ['d:1234']],
  ['The note says the decision 1234 times each lookup.', ['d:1234']],
  ['This project’s decision 1234 times the run.', ['d:1234']],
  ['Decision 1234 supersedes earlier work.', ['d:1234']],
  ['Decision 1234 takes apart the old argument.', ['d:1234']],
  ['Decision 1234, learnings 712 and 713 informed the rule.', ['d:1234', 'l:712', 'l:713']],
  ['Learnings 712 and 713,\r\n decision 1234 informed the rule.', ['d:1234', 'l:712', 'l:713']],
  ['We followed this project’s\n decision 1234 as a model.', ['d:1234']],
  ['We followed Harbor’s\n decision 1234 as a model.', []],
  ['Harbor’s decision 1234,\n learnings 712 and 713 informed it.', []],
  ['We followed Harbor’s\n\nDecision 1234 stands here.', ['d:1234']],
])('labels the intended subject or group through the production reader: %s', (text, ids) => {
  const corpus = corpusOf(
    [decision(1234, 'Choice 1234', before), decision(2000, text, after)],
    [learning(712, 'First learning', before), learning(713, 'Second learning', before)]
  );
  const query = build(corpus).v2.queries.find(({ id }: Query) => id === 'decision:2000');
  expect(query?.textCited ?? []).toEqual(ids);
  if (query) expect(query.full).toBe(text);
});

it('blanks a citation on a line that ends without a full stop', () => {
  // The label builder's sentences skip such a line, so only the whole-text reading sees "#11".
  const corpus = corpusOf([
    decision(11, 'Set the backup retention', before),
    decision(13, 'Keep the gate, see #11\nDrop the old path', after),
  ]);
  const { masked, positiveIds } = byId(build(corpus).v2.queries, 'decision:13');
  expect(positiveIds).toEqual(['d:11']);
  expect(masked).toBe('Keep the gate, see    \nDrop the old path');
});

it('does not call a positive supersedes-only when the row also cites it in its text', () => {
  const corpus = corpusOf([
    decision(11, 'Set the backup retention', before, { superseded_by: 13, status: 'superseded' }),
    decision(13, 'This supersedes decision #11.', after),
  ]);
  expect(byId(build(corpus).v2.queries, 'decision:13')).toMatchObject({
    positiveIds: ['d:11'],
    textCited: ['d:11'],
    supersedesOnly: [],
  });
});

it('blanks each citing sentence by itself, as the label builder read it', () => {
  // A code span does not cross a line, so the row cites both. Its citing sentences are joined by
  // a space: read as one text, the two backticks would pair up and hide "#11" from the mask.
  const corpus = corpusOf([
    decision(11, 'Set the backup retention', before),
    decision(12, 'Choose the checksum', before),
    decision(
      13,
      'The `alpha option follows decision #11.\nThe beta` option follows decision #12.',
      after
    ),
  ]);
  const { masked, positiveIds } = byId(build(corpus).v2.queries, 'decision:13');
  expect(positiveIds).toEqual(['d:11', 'd:12']);
  expect(masked).not.toMatch(/\d/);
});

it('blanks every citation the label builder recognises in the real-use query', () => {
  const corpus = corpusOf([
    decision(11, 'Set the backup retention', before),
    decision(12, 'Choose the checksum', before),
    decision(
      13,
      'Retention follows decision #11 and decision 12, and d:11 again. Nothing else.',
      after
    ),
  ]);
  const { masked, cite } = byId(build(corpus).v2.queries, 'decision:13');
  expect(cite).toBe('Retention follows decision #11 and decision 12, and d:11 again.');
  expect(masked).not.toMatch(/\d/);
  expect(masked).toMatch(/^Retention follows decision\s+and decision\s+, and\s+again\.$/);
  expect(citations.citationSpans(markPlainMentions(masked as string))).toEqual([]);
});

it('takes evidence and supersedes links only to local, earlier rows', () => {
  const evidence = JSON.stringify([
    { type: 'decision', id: 11 },
    { type: 'learning', id: 21 },
    { type: 'decision', id: 15 }, // later than the citing decision
    { type: 'decision', id: 17 }, // written at the same instant as the citing decision
    { type: 'decision', id: 99 }, // no such local row
    { type: 'document', id: 'docs/plan.md' },
    { type: 'learning', id: 'not-a-number' },
  ]);
  const corpus = corpusOf(
    [
      decision(11, 'Set the backup retention', before, { superseded_by: 14, status: 'superseded' }),
      decision(12, 'Choose the checksum', before, { superseded_by: 13 }),
      decision(13, 'Replace the checksum choice', middle, { evidence }),
      decision(14, 'Replace the retention rule', after),
      decision(15, 'A later, unrelated choice', after, { superseded_by: 11 }), // points backwards
      decision(16, 'Evidence that is not JSON', after, { evidence: '{broken' }),
      decision(17, 'Written in the same instant', middle),
    ],
    [learning(21, 'Backups need a restore drill', before)]
  );
  const links = linkPositives(corpus);
  expect([...links.evidence].map(([id, set]) => [id, [...set].sort()])).toEqual([
    [13, ['d:11', 'l:21']],
  ]);
  expect([...links.supersedes].map(([id, set]) => [id, [...set]])).toEqual([
    [14, ['d:11']],
    [13, ['d:12']],
  ]);

  const { v1, v2 } = build(corpus);
  expect(v1.queries).toEqual([]);
  // Rows whose positives come only from links have no citing sentence.
  expect(byId(v2.queries, 'decision:13')).toMatchObject({
    positiveIds: ['d:11', 'd:12', 'l:21'],
    textCited: [],
    cite: null,
    masked: null,
    full: 'Replace the checksum choice',
    supersedesOnly: ['d:12'],
  });
  expect(byId(v2.queries, 'decision:14')).toMatchObject({
    positiveIds: ['d:11'],
    supersedesOnly: ['d:11'],
  });
  expect(v2.counts.sources).toMatchObject({
    v1: { rows: 0, positives: 0 },
    evidence: { rows: 1, positives: 2 },
    supersedes: { rows: 2, positives: 2 },
  });
});

it('scores a mission objective on search, with its plain mentions', () => {
  const corpus = corpusOf(
    [decision(11, 'Set the backup retention', before), decision(12, 'Choose the checksum', before)],
    [],
    [
      {
        id: 's1-m01',
        created_at: after,
        started_at: after,
        project_id: 'fixture',
        objective: 'Apply decision #11 to the archive.',
        success_criteria: JSON.stringify(['The checksum of decision 12 is kept.']),
      },
    ]
  );
  const { v2 } = build(corpus);
  expect(byId(v2.queries, 'mission:s1-m01')).toMatchObject({
    kind: 'mission',
    positiveIds: ['d:11', 'd:12'],
    full: 'Apply decision #11 to the archive.\nThe checksum of decision 12 is kept.',
  });
  expect(v2.counts.sources.missionObjectives).toEqual({ rows: 1, positives: 2 });
});

it('labels a row whose own text holds the marker as it stands, and restores the others exactly', () => {
  // The first row's text holds the marker already, before a plain mention this module would mark.
  const odd = `Keep the note ${MARK} as written. This follows decision 11.`;
  const corpus = corpusOf([
    decision(11, 'Set the backup retention', before),
    decision(13, odd, after),
    decision(14, 'This follows decision 11.', after),
  ]);
  const { v2 } = build(corpus);
  // Row 13 is not marked, so its plain mention adds no label and its text is never rewritten.
  expect(v2.queries.map(({ id }: Query) => id)).toEqual(['decision:14']);
  expect(byId(v2.queries, 'decision:14')).toMatchObject({
    full: 'This follows decision 11.',
    positiveIds: ['d:11'],
  });

  // A row that holds the marker and cites with "#" is labelled, and keeps its marker.
  const cited = `Keep the note ${MARK} as written. This follows decision #11.`;
  const kept = build(
    corpusOf([decision(11, 'Set the backup retention', before), decision(15, cited, after)])
  ).v2;
  expect(byId(kept.queries, 'decision:15')).toMatchObject({ full: cited, positiveIds: ['d:11'] });
});

it('orders the rows by citing time, so a sharded run merges them the same way', () => {
  const corpus = corpusOf([
    decision(11, 'Set the backup retention', before),
    decision(30, 'Later row citing decision #11', after),
    decision(20, 'Earlier row citing decision #11', middle),
  ]);
  expect(build(corpus).v2.queries.map(({ id }: Query) => id)).toEqual([
    'decision:20',
    'decision:30',
  ]);
});

it('cuts every table at the cut-off, keeps a row written in that instant, and unstarts a later start', () => {
  const cutoff = Date.now() - 60_000;
  const stamp = (offsetMs: number): string => new Date(cutoff + offsetMs).toISOString();
  const rows = (prefix: number) => [
    { id: prefix + 1, created_at: stamp(-1) },
    { id: prefix + 2, created_at: stamp(0) },
    { id: prefix + 3, created_at: stamp(1) },
    // No known time: kept, as the labels count such rows apart.
    { id: prefix + 4, created_at: null },
  ];
  const mission = (id: string, created: number, started: number | null) => ({
    id,
    created_at: stamp(created),
    started_at: started === null ? null : stamp(started),
  });
  const corpus = {
    projectId: 'fixture',
    decisions: rows(10),
    learnings: rows(20),
    missions: [
      mission('before', -10, -5),
      mission('started-after', -10, 5),
      mission('after', 5, 6),
    ],
    sprints: [{ id: 'kept-as-it-is' }],
    collisionInventory: { strategic_decisions: rows(10), next_steps: rows(30) },
  };
  const cut = untilCutoff(corpus, cutoff);
  const ids = (list: Array<{ id: number }>): number[] => list.map(({ id }) => id);
  expect(ids(cut.decisions)).toEqual([11, 12, 14]);
  expect(ids(cut.learnings)).toEqual([21, 22, 24]);
  expect(ids(cut.collisionInventory.strategic_decisions)).toEqual([11, 12, 14]);
  expect(ids(cut.collisionInventory.next_steps)).toEqual([31, 32, 34]);
  // At the earlier measurement the second mission had not started: its citing time was its creation.
  expect(cut.missions).toEqual([
    mission('before', -10, -5),
    { ...mission('started-after', -10, 5), started_at: null },
  ]);
  expect(cut.sprints).toBe(corpus.sprints);
  // Without a cut-off the corpus is the staged one.
  expect(untilCutoff(corpus, NaN)).toBe(corpus);
});
