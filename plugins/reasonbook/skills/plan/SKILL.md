---
name: plan
description: Plan the next Reasonbook work from carry-forwards and the project's roadmap, with scope appropriate to its Ledger, Planner or Builder level. Use for Reasonbook planning and mission design, not to begin implementation automatically.
---

# Reasonbook plan

**First, check that the Reasonbook tools are here.** If `rbook_review` and the other Reasonbook
tools are not available, do not do the work: stop and tell the user which case applies. If the
session-start message or the server's instructions say Reasonbook is installing, they should start
a new session once installation finishes. Otherwise Reasonbook needs its local server, which runs in
Claude Code or Codex but not in claude.ai chat; the install steps are at
https://github.com/kneelinghorse/reasonbook#readme.

Read `rbook_review()`, the project's agent rules and its authoritative roadmap or foundational
documents. Start with open carry-forwards from
`rbook_context(action="next_steps", nextStepAction="list")`, following each answer's `Next page`
call until an answer names none, then consider the roadmap's next arc.
Explain which work is still needed, already done or obsolete; a surviving row is evidence to
review, not a command to execute. Preserve the user's priorities and previously settled choices.

Match the plan to the project's chosen level:

- **Ledger:** record meaningful decisions and learnings. Do not create a sprint hierarchy for a
  project that only needs a durable record.
- **Planner:** add actionable next steps, dependencies and evidence of completion. Keep work as
  next steps unless the user wants the Builder workflow.
- **Builder:** write the scoped design in the project's tracked Reasonbook planning documents. State the
  outcome, non-goals, interfaces, alternatives, dependencies, measurable success criteria and
  validation plan. Link the document in each mission's `referenceDocs`. Before ratification, obtain
  an independent blocking critic that tries both to confirm and refute the design; an advisory
  review is not a substitute. Plan-time review gets at most four blocking rounds and one verification
  round, five in all. Anything found after the last round is carried forward as a next step on the
  mission it touches, for that mission's build-time critics, and the plan is ratified. After round
  five, the feasibility rule gives way to the cap.

Ground designs in the code, tool contracts and data that will actually be used. For cross-store,
migration or concurrency work, probe the facts the design depends on and explicitly label any
remaining `UNVERIFIED-ASSUMPTION`. Include failure and recovery cases, with particular attention to
foreign stores, locks, absent or NULL data and the real dispatch boundary. A capability limit
belongs beside the scope claim it limits. Do not ratify an unresolved assumption that determines
whether the design can work.

Before ratification, search the plan's subjects with `rbook_decisions(action="search", query="<subject>")`
and read relevant active decisions from the current project in full with
`rbook_decisions(action="show", decisionId=<id>)`.
When recording a ratified choice that contradicts an active decision, restate every clause that still
holds and the reason for the change in the replacement, and record it with `supersedes=[<old id>]`.
When a choice only adds to an active decision, cite it with `evidence=[{type:"decision", id:"<old id>"}]`
and leave the cited decision active.

Capture the choices and their reasons with `rbook_decisions(action="record", content="<decision>")`;
link relevant evidence and mission provenance when available. For next-step planning, reuse the
task's planning session or open one with `rbook_session(action="start", type="planning", title="<topic>")`. Use
`rbook_session(action="capture", category="next-step", content="<action and completion evidence>")`
for planned next steps in the current planning session; each is a next step from the moment it
is captured. Complete that session when planning is finished. Do not open one solely to record a
decision. In record text, cite another record in this project as "decision #N" or "learning #N"
and say what it is.

For Builder work, use `rbook_sprint(action="add")`, `rbook_mission(action="add")` and
`rbook_mission(action="depends")` with the tools' current schemas, after scope and dependencies are
settled. Each mission needs a concrete objective and criteria that distinguish done from merely
attempted. Resolve product scope, budget and irreversible tradeoffs with the operator when those
choices are still open; do not ask again about an approved plan. Report the ratified work and any
unresolved choices. Planning ends with a usable record; start building only when requested.
