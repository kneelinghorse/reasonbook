# Reasonbook plugin

Reasonbook is the record your agents keep for a project: what was decided and why, what was learned, and
what is still open. The next conversation, in Claude Code or in Codex, picks up from that record
instead of starting over. The record is a SQLite file inside your project, `rbook/db/rbook.sqlite`. The
agent records its own routine choices directly; a choice that is yours, it drafts with
`Would record:` and records only once you approve.

[<img src="https://raw.githubusercontent.com/kneelinghorse/reasonbook/main/docs/demo/reasonbook-handoff.gif" width="480" alt="A recorded handoff between Claude Code and Codex">](https://github.com/kneelinghorse/reasonbook/blob/main/docs/demo/reasonbook-handoff.mp4)

A 65-second replay of recorded runs; [the receipts](https://github.com/kneelinghorse/reasonbook/blob/main/docs/demo/README.md) explain what was checked.
[Your first ten minutes](https://github.com/kneelinghorse/reasonbook/blob/main/docs/first-ten-minutes.md) walks through installation, a first choice and its retrieval.

## Install

In Claude Code:

```sh
claude plugin marketplace add kneelinghorse/reasonbook
claude plugin install reasonbook@reasonbook
```

In Codex, `codex plugin marketplace add kneelinghorse/reasonbook`, then `codex plugin add reasonbook@reasonbook`.
Start a new session once it is installed.

In Claude Code, uninstall `cmos@cmos` before refreshing its marketplace, then install
`reasonbook@reasonbook`. Use `claude plugin uninstall cmos@cmos --scope user`, replacing
`user` with the original `project` or `local` scope; for a local installation, run it from
that project. If refresh already happened and uninstall says “not found”, follow the
[migration guide](https://github.com/kneelinghorse/reasonbook/blob/main/docs/migrating-from-cmos.md#recover-an-already-refreshed-claude-marketplace).
Upgrade every client before moving a record.

In Codex, remove a plugin installed under its former name first, because both plugins answer as the
same server: `codex plugin remove cmos@cmos`, and `codex plugin remove cmos-chat@cmos` for the chat
plugin.

## Where it works

- **Claude Code.**
- **Codex,** through this same plugin, or the conversation-focused `reasonbook-chat` plugin; the
  repository's README covers both.
- **Not claude.ai chat:** Reasonbook needs its local server, which chat does not run. Without it, the
  skills stop and say so.

It needs Node.js 20 or newer on your machine.

## What it runs, sends and fetches

- **A local MCP server.** The plugin starts the Reasonbook server on your machine over stdin and stdout.
  It opens no network port.
- **One install from npm.** On first launch the plugin installs its exact Reasonbook version from your npm
  registry: into the plugin's data folder in Claude Code, or into `~/.config/rbook/plugins` in
  Codex (with legacy config fallback for existing installations). npm also runs SQLite's install script, which downloads a prebuilt build from its GitHub
  releases, or Node's headers from nodejs.org to build one. Until the install finishes, Claude Code
  runs the same version through `npx`, and Codex says it is installing. Start a new session once
  installation finishes to load the record and, in Codex, the tools.
- **Your record stays local by default.** With a stored user-scoped key or environment credentials,
  closes and registered-project writes can upload the whole database to the optional dashboard.
  To block these uploads for one project, update and restart older servers first. They ignore
  this control. Preview `reasonbook config dashboard-upload off --project-root /path/to/project`
  in the full CLI and add `--apply` after checking the folder and ID. Already admitted requests
  can finish. The choice stays with this record folder. Requested messages still need a valid
  sender and carry their contents. Sharing and hosted recovery remain separate. Only restore
  `inherit` on the owner's explicit request because queued uploads can send work done while off.
  Requested dashboard calls can also use a project key, which remains valid after logout.
  Direct sharing exchanges records with configured peers without dashboard sign-in.
  `RBOOK_CHECKPOINT_SYNC=off` stops automatic uploads and manual backfill when supplied to the
  server; other requested dashboard calls and shared-record exchanges remain available.
  The developer plugin requests forwarding of this setting and the sharing controls;
  the local directory edition separately disables these transfers. Forwarding through
  every client loader is unverified. The local usage log is never uploaded. Whole-store transfers
  can include stored draft text and assistant excerpts; dashboard diagnostic errors can quote record
  values. The privacy policy explains these separate data flows and their retention.

[Trust](https://github.com/kneelinghorse/reasonbook/blob/main/docs/trust.md) has the full list and how
to turn each part off. [Privacy](https://github.com/kneelinghorse/reasonbook/blob/main/docs/privacy.md)
explains collection, dashboard account visibility, retention and removal.

[Reviewer setup and exact cases](https://github.com/kneelinghorse/reasonbook/blob/main/docs/reviewer/README.md)
use fictional records and explain reset and observed coverage.

## The five hooks

On prompt submit, Claude Code prompt classification can read up to a 4 MiB tail of the main
transcript. Stop scans main and selected subagent transcripts within a shared 4 MiB read budget
for outside-content markers; when no assistant text is supplied, it can also read the newest
256 KiB for the last reply. These reads distinguish user prompts from harness notices and find proposals. Prompt classification happens before the
project's ambient-off check. Codex transcript paths are discarded. Harness attribution also reads
process metadata with `ps` to link a child process to its parent conversation; it does not read
other processes' memory. Session-start and session-end hooks can start shared-record synchronization
for a configured shared copy, independently of the server's timer. `RBOOK_SHARED_SYNC=off` in the
hook environment stops those automatic exchanges.

| Hook          | What it does                                                                                                                                                                  |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session start | Adds a digest of the project's record, your operator profile and the drafts waiting for you; in a Git repository, notes the commit and the changed file names for session end |
| Prompt submit | May add previews of related decisions and drafts. Keeps your reply to a draft until later binding or session cleanup deletes its row.                                         |
| Stop          | Keeps up to three closing `Would record:` lines and preceding assistant excerpts as drafts before approval; expiry does not delete stored drafts                              |
| Pre-compact   | Adds nothing; the next session start adds the digest again                                                                                                                    |
| Session end   | Closes the sessions the conversation opened                                                                                                                                   |

A timely plain yes can be linked to a decision for up to two hours after you answer. A nuanced
answer or a late yes can be linked only during the turn when you answer. The local excerpt can
outlast that turn.

Deleting an excerpt row can leave its text in SQLite free pages in the user-only runtime file.
This cleanup does not guarantee physical erasure.

To turn the hooks off in one project, run `npx --prefer-offline -y @aquex/reasonbook@4.19.0 ambient off` in that
project, with the version this plugin installed; `ambient on` turns them back on. To turn everything
off, disable or uninstall the plugin.

## Try it

Open a project folder and ask:

1. "Start a Reasonbook record for this project." The agent asks how much structure you want and starts at
   that level; a Ledger keeps decisions and lessons.
2. "Record that we use PostgreSQL rather than SQLite for the API, because we need row-level
   security." The decision and its reason go into the record.
3. "Why did we choose PostgreSQL?" In this or any later session, the agent answers from the record.

## Support

Report problems and ask questions in the
[issue tracker](https://github.com/kneelinghorse/reasonbook/issues). Report security issues as
[SECURITY.md](https://github.com/kneelinghorse/reasonbook/blob/main/SECURITY.md#reporting-a-vulnerability)
describes.

Apache-2.0.
