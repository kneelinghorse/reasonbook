// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Shipped skills follow paginated records so a capped answer never stands in for the whole list.
// ABOUTME: Plan review has the same five-round bound and feasibility precedence in its three homes.

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { RBOOK_ACTION_PARAMS } from '../../src/tools/rbook/action-params';
import { RBOOK_FEEDBACK_ACTIONS } from '../../src/tools/rbook/rbook-feedback';
import { NEXT_STEP_ACTIONS } from '../../src/tools/rbook/rbook-next-steps';
import { inspectNpmPack } from '../docs/npm-pack-inspection';
import { requiresPrivateEvidence } from '../helpers/public-mirror';

const ROOT = path.resolve(__dirname, '../..');
const normalized = (text: string) => text.replace(/\s+/g, ' ').toLowerCase();
const CAP_AUTHORITY = requiresPrivateEvidence({
  reason: 'this repository’s plan-review cap and rules pointer',
  paths: {
    agents: 'agents.md',
    buildSessionPrompt: 'rbook/docs/build-session-prompt.md',
  },
});

/**
 * The design's universe (s106-m03, settled item 5): the files `git grep -lE
 * 'action="list"|nextStepAction="list"' -- plugins` returns, nine at m03's start, derived here at
 * run time so a skill added later is held to the same rule. A call pages when its action publishes
 * `page` (the applicability contract), and every paged answer ends with a `Next page:` call.
 */
function skillFiles(): string[] {
  return execFileSync('git', ['ls-files', 'plugins'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .filter((rel) =>
      /action="list"|nextStepAction="list"/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
    );
}

/**
 * Each `rbook_<tool>(… action="<action>" …)` call in a file, with the sub-action it names
 * (`nextStepAction`, `constraintAction`), which defaults to list.
 */
function calls(text: string): Array<{ tool: string; action: string; sub: string }> {
  const found: Array<{ tool: string; action: string; sub: string }> = [];
  for (const match of text.matchAll(/\b(rbook_\w+)\(([^)]*)\)/g)) {
    const action = /(?:^|[\s,])action="(\w+)"/.exec(match[2])?.[1];
    const sub = /(?:nextStepAction|constraintAction)="(\w+)"/.exec(match[2])?.[1] ?? 'list';
    if (action) found.push({ tool: match[1], action, sub });
  }
  return found;
}

/** A call pages when its action publishes `page` and it reads a list, not a write sub-action. */
const pages = (tool: string, action: string, sub = 'list'): boolean =>
  (RBOOK_ACTION_PARAMS[tool]?.[action]?.includes('page') ?? false) &&
  ['list', 'review'].includes(sub);

/** The two instructions a paged list needs, matched separately so neither can stand in for both. */
const FOLLOWS = /until\s+an\s+answer\s+names\s+none/;
const REREADS = /read\s+it\s+again\s+before\s+its\s+`?Next\s+page`?\s+call/;

/**
 * Whether a skill also acts on a paged list it reads: it names one of that list's write actions,
 * taken from the published action enums, so acting moves its later rows up a page.
 */
const WRITES: Readonly<Record<string, RegExp>> = {
  'rbook_feedback list': new RegExp(
    RBOOK_FEEDBACK_ACTIONS.filter((a) => a !== 'list')
      .map((a) => `\`${a}\`|action="${a}"`)
      .join('|')
  ),
  'rbook_context next_steps': new RegExp(
    NEXT_STEP_ACTIONS.filter((a) => a !== 'list' && a !== 'show')
      .map((a) => `nextStepAction="${a}"`)
      .join('|')
  ),
};

describe('shipped skills follow the pages of a paged list (s106-m03)', () => {
  const files = skillFiles();

  it('finds the design’s universe of list-reading skills', () => {
    // Nine at m03's start, in both plugins; a later skill joins without editing this test.
    expect(files.length).toBeGreaterThanOrEqual(9);
    expect(files.some((rel) => rel.startsWith('plugins/reasonbook-chat/'))).toBe(true);
    expect(files.some((rel) => rel.startsWith('plugins/reasonbook/'))).toBe(true);
  });

  it('every skill that calls a paged action tells the agent to follow Next page', () => {
    const paged: string[] = [];
    const acting: string[] = [];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const call of calls(text).filter((c) => pages(c.tool, c.action, c.sub))) {
        paged.push(`${rel} ${call.tool} ${call.action}`);
        // The chat plugin forbids backticked commands, so the words are matched bare.
        const acts = WRITES[`${call.tool} ${call.action}`]?.test(text) ?? false;
        expect({
          rel,
          call,
          follows: FOLLOWS.test(text),
          rereads: !acts || REREADS.test(text),
        }).toEqual({ rel, call, follows: true, rereads: true });
        if (acts) acting.push(rel);
      }
    }
    // Non-vacuity: the feedback skill reads rbook_feedback list, and three skills the next-steps
    // list, all of which page.
    expect(paged).toEqual(
      expect.arrayContaining([
        'plugins/reasonbook/skills/feedback/SKILL.md rbook_feedback list',
        'plugins/reasonbook/skills/close-out/SKILL.md rbook_context next_steps',
        'plugins/reasonbook/skills/plan/SKILL.md rbook_context next_steps',
        'plugins/reasonbook-chat/skills/next-up/SKILL.md rbook_context next_steps',
      ])
    );
    // And the two that act on what they read are held to the re-read instruction too.
    expect([...new Set(acting)].sort()).toEqual([
      'plugins/reasonbook/skills/close-out/SKILL.md',
      'plugins/reasonbook/skills/feedback/SKILL.md',
    ]);
  });

  it('reads the project list whole, and a write sub-action needs no pages', () => {
    // rbook_project list returns every registered project; its answer is not capped.
    expect(pages('rbook_project', 'list')).toBe(false);
    expect(pages('rbook_context', 'next_steps', 'list')).toBe(true);
    expect(pages('rbook_context', 'next_steps', 'carry')).toBe(false);
    expect(pages('rbook_feedback', 'list')).toBe(true);
  });
});

describe('plan-time review stops at the ratified five-round cap (s110-m05)', () => {
  const plan = fs.readFileSync(path.join(ROOT, 'plugins/reasonbook/skills/plan/SKILL.md'), 'utf8');
  const rounds = 'four blocking rounds and one verification round';
  const precedence = 'after round five, the feasibility rule gives way to the cap';
  const carry = 'carried forward as a next step on the mission it touches';

  it('bounds the shipped skill and explicitly settles its feasibility-rule conflict', () => {
    const text = normalized(plan);
    for (const clause of [rounds, precedence, carry, 'the plan is ratified'])
      expect(text).toContain(clause);
  });

  CAP_AUTHORITY.describe('private rule and build prompt agree with the shipped cap', () => {
    it('keeps the same round counts, carry and feasibility precedence in all three homes', () => {
      const prompt = normalized(fs.readFileSync(CAP_AUTHORITY.paths.buildSessionPrompt, 'utf8'));
      const agents = normalized(fs.readFileSync(CAP_AUTHORITY.paths.agents, 'utf8'));
      for (const text of [normalized(plan), prompt, agents]) {
        expect(text).toContain(rounds);
        expect(text).toContain(precedence);
      }
      expect(prompt).toContain(carry);
      expect(prompt).toContain('the plan is ratified');
      expect(agents).toContain('later findings carry forward');
      expect(agents).toContain('(rbook/docs/build-session-prompt.md)');
    });
  });
});

describe('shipped direct record writers teach typed local citations (s115-m02)', () => {
  const directWrite = /action="record"|action="capture"|category="(learning|next-step|decision)"/;
  const expected = [
    'plugins/reasonbook-chat/skills/capture-notes/SKILL.md',
    'plugins/reasonbook-chat/skills/next-up/SKILL.md',
    'plugins/reasonbook-chat/skills/propose-decision/SKILL.md',
    'plugins/reasonbook/skills/build/SKILL.md',
    'plugins/reasonbook/skills/plan/SKILL.md',
    'plugins/reasonbook/skills/record-decision/SKILL.md',
  ];

  it('publishes guidance on naming the local record and describing it in all six skills', () => {
    const sources = execFileSync('git', ['ls-files', 'plugins'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter((rel) => /^plugins\/reasonbook(?:-chat)?\/skills\/[^/]+\/SKILL\.md$/.test(rel));
    const writers = sources.filter((rel) => directWrite.test(readSkill(rel)));
    expect(writers).toEqual(expected);
    const packed = inspectNpmPack(ROOT).files;
    const missing = writers.filter(
      (rel) =>
        !packed.has(rel) ||
        !/cite another record in this project as "decision #n" or "learning #n" and say what it is/.test(
          normalized(readSkill(rel))
        )
    );
    expect(missing).toEqual([]);
  });

  const readSkill = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
});

describe('shipped decision review at ratification and close (s113-m05)', () => {
  const close = normalized(
    fs.readFileSync(path.join(ROOT, 'plugins/reasonbook/skills/close-out/SKILL.md'), 'utf8')
  );
  const plan = normalized(
    fs.readFileSync(path.join(ROOT, 'plugins/reasonbook/skills/plan/SKILL.md'), 'utf8')
  );

  it('bounds explicit triage across both row types before the pre-close validation boundary', () => {
    const begin = close.indexOf('rbook_decisions(action="review", includeapproaching=false)');
    const boundary = close.indexOf('after these writes, finish any final pre-close commit');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(begin).toBeLessThan(boundary);
    const triage = close.slice(begin, boundary);
    expect(triage).toMatch(/up to 50 due rows total across decisions and learnings/);
    expect(triage).toMatch(
      /read each selected row in full.*decisions\(action="show".*learnings\(action="show"/
    );
    expect(triage).toMatch(/re-read the same numbered page before.*`next page`/);
    expect(triage).toMatch(/stop at the end of the due set or.*50/);
    expect(triage).toMatch(/list each triaged id and its action in the close summary/);
    expect(close.slice(boundary)).toMatch(
      /preserve the default of leaving decisions and learnings active/
    );
  });

  it('bases each lifecycle action on the row, with a pointer for a replaced decision', () => {
    expect(close).toMatch(/archive.*recorded a moment.*tracked document/);
    expect(close).toMatch(
      /rbook_decisions\(action="batch_update", decisionids=\[[^\]]+\], status="archived"\)/
    );
    expect(close).toMatch(
      /supersede.*one at a time.*rbook_decisions\(action="update", decisionid=[^,]+, supersededby=[^)]+\)/
    );
    expect(close).toMatch(/learnings one at a time/);
    expect(close).toMatch(
      /reaffirm.*still binds and has no tracked document home.*printed reaffirm command/
    );
    expect(close).toMatch(
      /unresolved operator action.*resolved by a verified record or carried as an explicit next step.*archive/
    );
    expect(close).toMatch(/ask the operator only about a substantive choice/);
    expect(close).toMatch(/lifecycle changes to this project's own rows/);
    expect(close).toMatch(/verify each action.*receipt and saved state.*read each id again/);
    expect(close).toMatch(/verify every requested id/);
    expect(close).toMatch(
      /verify each action.*receipt.*batch.*failed.*lookupfailed.*writefailures/
    );
  });

  it('checks active decisions before ratification and distinguishes replacement from extension', () => {
    const begin = plan.indexOf('before ratification, search');
    expect(begin).toBeGreaterThanOrEqual(0);
    const ratification = plan.slice(begin, plan.indexOf('capture the choices', begin));
    expect(ratification).toMatch(/search.*plan's subjects.*active decisions/);
    expect(ratification).toMatch(/active decisions from the current project/);
    expect(ratification).toMatch(
      /contradict.*restate every clause that still holds.*reason.*supersedes=\[/
    );
    expect(ratification).toMatch(/only adds.*evidence=\[\{type:"decision", id:.*leave.*active/);
  });
});
