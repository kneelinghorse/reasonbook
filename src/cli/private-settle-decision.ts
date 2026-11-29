// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks whether the selected decision uniquely qualifies for a private settlement.
// ABOUTME: Refusal reasons expose eligibility and coverage without quoting either record.
import type Database from 'better-sqlite3';
import { draftCoverage } from '../tools/rbook/draft-grammar';
import { privateAnswerMatches } from '../tools/rbook/private-answer-match';
import { storedTimeMs } from '../tools/rbook/stored-time';

interface Candidate {
  decision_text: string;
  created_at: string;
}

interface SelectedDecision extends Candidate {
  project_id: string;
  session_project: string | null;
  owner_key: string | null;
  status: string;
  superseded_by: number | null;
  approval_mode: string | null;
}

const MODES = ['approved', 'agent-judged', 'agent-attested'] as const;
const INVALID_TIME =
  'invalid-time: A possible answer has an invalid or future time. Check the recorded decision.';

function replacement(db: Database.Database, projectId: string, selected: number, next: number) {
  const seen = new Set([selected]);
  const read = db.prepare(
    'SELECT superseded_by FROM strategic_decisions WHERE id=? AND project_id=?'
  );
  while (Number.isSafeInteger(next) && next > 0 && !seen.has(next)) {
    seen.add(next);
    const row = read.get(next, projectId) as { superseded_by: number | null } | undefined;
    if (!row) break;
    if (row.superseded_by === null) return `Review its replacement d:${next}.`;
    next = row.superseded_by;
  }
  return 'Review its recorded replacement.';
}

export function verifySelectedDecision(
  db: Database.Database,
  projectId: string,
  owner: string,
  selectedId: number,
  draftText: string,
  created: number,
  now: number,
  shared: boolean
): void {
  const selected = db
    .prepare(
      `SELECT d.decision_text,d.created_at,d.project_id,d.status,
      d.superseded_by,d.approval_mode,s.project_id AS session_project,s.owner_key
    FROM strategic_decisions d LEFT JOIN sessions s ON s.id=d.author_session_id
    WHERE d.id=?`
    )
    .get(selectedId) as SelectedDecision | undefined;
  if (!selected)
    throw new Error(
      shared
        ? 'The selected decision is missing from this copy. Sync first and retry.'
        : 'The selected decision is absent. Check the decision in this project.'
    );
  if (
    selected.project_id !== projectId ||
    (selected.session_project !== null && selected.session_project !== projectId)
  )
    throw new Error(
      'other-project: The decision or its chat belongs to another project. Check the selected decision.'
    );
  if (
    selected.session_project === null ||
    typeof selected.owner_key !== 'string' ||
    !selected.owner_key.startsWith('ext:')
  )
    throw new Error('unknown-chat: The decision has no verified chat. Check its recorded session.');
  if (selected.owner_key !== owner)
    throw new Error(
      'other-chat: The decision belongs to a different chat. Check the original chat’s decisions.'
    );
  if (selected.superseded_by !== null)
    throw new Error(
      `superseded: The decision has a replacement. ${replacement(db, projectId, selectedId, selected.superseded_by)}`
    );
  if (selected.status !== 'active')
    throw new Error('inactive: The decision is inactive. Check its recorded status.');
  if (selected.approval_mode === 'autonomous')
    throw new Error(
      'declared-autonomous: The decision was recorded autonomously. Leave the draft pending.'
    );
  if (selected.approval_mode !== null && !MODES.some((mode) => mode === selected.approval_mode))
    throw new Error(
      'unsupported-mode: The decision has an unsupported approval mode. Check its record.'
    );
  const at = storedTimeMs(selected.created_at);
  if (!Number.isFinite(at) || at > now) throw new Error(INVALID_TIME);
  const newer = at > created;
  const matches = privateAnswerMatches(draftText, selected.decision_text, newer);
  if (!matches && !newer)
    throw new Error(
      'older: An older decision answers only when it repeats the whole keep instruction exactly. Check the selected decision.'
    );

  const others = db.prepare(`SELECT d.decision_text,d.created_at
    FROM strategic_decisions d JOIN sessions s ON s.id=d.author_session_id
    WHERE d.project_id=? AND s.project_id=? AND s.owner_key=? AND d.status='active'
    AND d.superseded_by IS NULL AND (d.approval_mode IS NULL OR d.approval_mode IN (?,?,?))
    AND d.id<>?`);
  let sibling = false;
  for (const row of others.iterate(
    projectId,
    projectId,
    owner,
    ...MODES,
    selectedId
  ) as Iterable<Candidate>) {
    const time = storedTimeMs(row.created_at);
    if (!Number.isFinite(time)) {
      if (matches && privateAnswerMatches(draftText, row.decision_text, true))
        throw new Error(INVALID_TIME);
      continue;
    }
    if (time > now || !privateAnswerMatches(draftText, row.decision_text, time > created)) continue;
    if (matches)
      throw new Error(
        'another-qualifies: Another decision qualifies for this draft. Review the recorded choices.'
      );
    sibling = true;
    break;
  }
  if (!matches) {
    const coverage = Math.round(draftCoverage(draftText, selected.decision_text) * 100);
    const next = sibling
      ? ' Review the recorded choices: another decision from that chat may qualify.'
      : ' Leave the draft pending.';
    throw new Error(
      `not-a-supported-answer: The selected decision covers ${coverage}% of the draft’s subject and does not establish an answer.${next}`
    );
  }
}
