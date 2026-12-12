# Migrating from CMOS to Reasonbook 4

Reasonbook 4 changes the installed commands and tool names. It can still read an existing
CMOS record in place. Upgrade your clients first; move files only when you are ready.

| Surface               | Previous name         | Reasonbook 4                 |
| --------------------- | --------------------- | ---------------------------- |
| npm package           | `@aquex/cmos-mcp`     | `@aquex/reasonbook`          |
| CLI                   | `cmos-mcp`            | `reasonbook`                 |
| MCP tools             | `cmos_*`              | `rbook_*`                    |
| Project database      | `cmos/db/cmos.sqlite` | `rbook/db/rbook.sqlite`      |
| Default shared config | `~/.config/cmos-mcp`  | `~/.config/rbook`            |
| Environment settings  | `CMOS_*`              | `RBOOK_*`                    |
| Project addresses     | `cmos://…`            | `rbook://…`                  |
| Developer plugin      | `cmos@cmos`           | `reasonbook@reasonbook`      |
| Codex chat plugin     | `cmos-chat@cmos`      | `reasonbook-chat@reasonbook` |

The old CLI and MCP tool names are not aliases in version 4. Update saved tool
permissions, prompts, scripts and manual MCP configurations. Use `rbook` as the server
entry name, and reconnect the client so it discovers the new tool names.

Existing `cmos/` records remain readable when no `rbook/` folder exists. Shared config
resolution retains the existing legacy registry; if both locations contain a registry,
Reasonbook warns and chooses `~/.config/rbook`. `RBOOK_*` settings take precedence over
matching `CMOS_*` settings, including an explicitly empty value. Old `cmos://` addresses
remain accepted. Reading an old record does not move it or rewrite its history.

## See what is left to move

`doctor` lists what this machine still runs or keeps under the old names, with the fix for each in
the order this guide applies them. It checks the installs, the Claude Code and Codex plugins and
manual servers, saved tool permissions, each registered project's record and the config folder:

```sh
npx --prefer-offline -y @aquex/reasonbook@4.18.0 doctor
```

It writes nothing and exits 0 only when nothing needs fixing. Add `--offline` to skip its one
lookup of the latest version on npm, or `--format json` for the same answer as data.

## Upgrade installations first

Requires Node.js 20 or newer. Replace a globally installed old package if present:

```sh
npm uninstall -g @aquex/cmos-mcp
npm install -g @aquex/reasonbook@4.18.0
reasonbook --version
```

Without a global installation, use the scoped package explicitly:

```sh
npx --prefer-offline -y @aquex/reasonbook@4.18.0 --version
```

Update every manual MCP package pin to `@aquex/reasonbook@4.18.0`. A server that runs
local `dist/` files needs a 4.x build too. See [client configuration](getting-started.md)
and [harness setup](harnesses.md).

For **Claude Code**, uninstall the old plugin **before refreshing its marketplace**.
Use the scope where it was installed: `user`, `project` or `local`. For a user installation:

```sh
claude plugin uninstall cmos@cmos --scope user
claude plugin marketplace add kneelinghorse/reasonbook
claude plugin install reasonbook@reasonbook --scope user
```

Only run the uninstall for an installed old plugin. Replace `user` with the correct
scope; for a local installation, run the command from that project. Remove old installations
from every scope in which they remain enabled. Keeping
`cmos@cmos` and updating it is not the 4.x upgrade path. If the marketplace already refreshed and
uninstall says “not found”, follow the [recovery steps](#recover-an-already-refreshed-claude-marketplace).

For **Codex**, remove each old plugin you have installed, then add its replacement:

```sh
codex plugin remove cmos@cmos
codex plugin marketplace add kneelinghorse/reasonbook
codex plugin add reasonbook@reasonbook
```

For the chat plugin, remove `cmos-chat@cmos` and add `reasonbook-chat@reasonbook` instead.
Review changed hook definitions through your client's normal trust workflow. Remove
duplicate manual server or hook registrations, preserving unrelated entries. Start a new
session and verify that the client exposes `rbook_*` tools before planning a move.

## Recover an already-refreshed Claude marketplace

Claude Code 2.0.76 can report `cmos@cmos` as “not found” after the marketplace refreshes,
even though its installed record remains. Temporarily restore the old marketplace so
Claude can uninstall that record, then install the new plugin. This sequence was checked
at user and local scopes; the pinned public 3.5.0 marketplace remains available.

From the affected project for a local installation, run:

```sh
claude plugin marketplace remove cmos
claude plugin marketplace add https://github.com/kneelinghorse/reasonbook.git#v3.5.0
claude plugin uninstall cmos@cmos --scope user
claude plugin marketplace remove cmos
claude plugin marketplace add kneelinghorse/reasonbook
claude plugin install reasonbook@reasonbook --scope user
```

Replace `user` with the original scope. If `reasonbook` is already listed by
`claude plugin marketplace list`, skip the final marketplace add. The temporary old
marketplace is only for removing the installed old ID; do not start a session with it.
Do not edit Claude's installation registry or trust records by hand.

## Preview the project changes

The command is a dry run unless you add `--apply`. Run it from the project root, or
select a root explicitly; `--project-root` is an alias for `--project`.

```sh
npx --prefer-offline -y @aquex/reasonbook@4.18.0 migrate --project /absolute/path/to/project
```

The JSON result lists proposed changes and text left for review. A successful preview
does not establish that the database will be safe to move when you apply it.

To update instructions while keeping the database where it is:

```sh
npx --prefer-offline -y @aquex/reasonbook@4.18.0 migrate --docs-only --project /absolute/path/to/project
npx --prefer-offline -y @aquex/reasonbook@4.18.0 migrate --docs-only --apply --project /absolute/path/to/project
```

This covers root `AGENTS.md`/`agents.md`, `CLAUDE.md`, `.mcp.json`, and the record's
`README.md` and tier guides. It updates identifiers, refreshes unchanged generated
lines, hook-less blocks and seed guides, and preserves paths to folders that have not
moved. Hand-edited owned lines or blocks are left for review with a proposed replacement.
Ordinary prose is not broadly renamed. A package explicitly pinned below version 4 is
refused; update that pin first.

## Move the project record

Update your own source code, scripts and other configuration that refer to `cmos/`;
those files are outside the document migration's scope. Reasonbook 4.0 and later may keep
running, in any project and in this one: every 4.x release checks for a move before it opens a
record, and refuses that record until the move ends. Stop any older runtime, and any CLI job,
plugin installer or database viewer that has the record open. A record whose store has ever had a
sync peer waits for every Reasonbook runtime, as before: a 4.1 to 4.9 server that syncs it, as it keeps
doing for a record it once saw shared, ends at its next sync during a move. The dry run lists, under
`blocked`, what the apply's checks of server entries, clients, runtimes and open files would
refuse now. Agent sessions working in this project may still use the `cmos/` paths they read
before the move, and a file one writes there makes the old folder again: restart them after the
move, or tell them where the record is now.

```sh
npx --prefer-offline -y @aquex/reasonbook@4.18.0 migrate --apply --project /absolute/path/to/project
```

The command refuses configured legacy clients, a running Reasonbook runtime older than 4.0 (one
named `cmos-mcp`, or whose manifest gives a version below 4.0.0 or none it can read), open file
handles and unavailable process or handle inspection. It does not stop processes for you. Both
record folders already existing, or a symlinked record or symlinked/hardlinked database, also
cause a refusal.

On Unix, apply commands for the same project or shared-config parent coordinate across processes
on the same host and under the same OS account. The account home must provide a private
`.reasonbook-migration-locks` directory on a filesystem that supports SQLite locking. Project path
aliases share the same lock. If migrate reports an unsafe coordinator location, inspect the path it
names. Keep the coordinator files in place. Let any apply started with an older CLI finish before
using this version. Dry runs take no migration coordinator lock.

Before renaming, it checkpoints the database and takes its exclusive lock, writes
`db/snapshots/pre-migrate-<uuid>.sqlite` from it, and adds ignore rules for the database, WAL/SHM
files and that backup. It holds the lock through both renames, so a program that opens the old
file meanwhile cannot lose a write: each fails, or lands in the moved store. A successful move changes `cmos/` to `rbook/` and the
database filename to `rbook.sqlite`. It then updates the covered documents and existing local
registration. Project identity and historical rows stay intact. Review the reported files and
remaining text before committing your changes.

### What git sees before and after the move

The apply asks git what it sees before it writes anything, and again after both renames while it
still holds the lock: the work tree and repository, each worktree, the files git reads its ignore
rules from and six settings that change them, its config, and which untracked files it ignores. If
an ignored file would show, a file git shows outside the record would be hidden, git's work tree, repository or
worktrees would change, or git would read different ignore rules or a different value of one of
those six settings, the apply renames the record back and refuses; any other change in git's config
is only reported. The refusal names each difference and says whether the move itself caused it or
something else changed the repository meanwhile, in which case retrying once nothing else is
changing it is enough. A git that cannot answer before the move refuses before any write; one that
fails after the renames refuses and renames the record back. Each refused attempt leaves its
`pre-migrate-*.sqlite` backup, so they accumulate until you delete them. The apply prints one line on
stderr each time it asks git.

When `GIT_DIR`, `GIT_WORK_TREE` or another variable that points git at a repository is set, the
apply also asks git from the folder you ran it in, with those variables, and compares that view too.
Run it from outside the record folder then; from inside it, it refuses before any write.

The dry run cannot rename, so it compares nothing. Under `predicted` it lists, as "the apply may
refuse", each file git itself reads that lies inside the record folder: config files, the git
directory, worktrees and ignore files. A file the move would bring in under `rbook/` cannot be named
in advance, and a config file in the record that sets nothing the apply checks is named although the
apply then moves. Under `blocked` it lists a git failure, rules in the record that would expose a
file, and a submodule in the record folder, beside the checks above.

The comparison does not cover repositories inside this one (submodules and nested repositories),
whose rules git reads separately; the result names those git lists, which leaves out one inside an
ignored folder. Nor does it cover
another worktree's `config.worktree`, another shell's environment or another git, a `GIT_DIR` that
names no work tree (git then takes the folder you ran in as the work tree), or variables that
resolve only from another folder, which it skips. A setting whose value names a path inside the
record but changes nothing the comparison checks, such as a `core.hooksPath` there, is reported
rather than refused: point it at `rbook/` after the move. A sparse partial clone whose remote cannot
be reached refuses when a `.gitignore` outside its checked-out area has no local copy, because git
itself cannot list what it ignores then. The check needs git 2.18.0 or later; an older git refuses
before any write.

### Finish the Git index update

Run apply and retries while no other command is writing this worktree's Git index.
The move refuses before renaming the record if the index lists a submodule under the old folder,
including under a plausible alternate spelling. Use Git to move the submodule out of the record
folder before rerunning apply.

The database can move successfully while the index update waits. In that case the JSON result
names the paths or conflicts in `left`, and `.rbook-migration-pending.json` records the remaining
step. Ambiguous spellings and paths Git refuses to stage leave the index intact. Review the staged
paths with `git ls-files --stage`. In a sparse checkout, use
`git -c core.sparseCheckout=false ls-files -t --stage` to see stored skip-worktree flags.
Resolve the reported paths
individually, keeping any staged content and executable bits you intend to commit. Check the
working-tree `.gitignore` edits too. While Git still tracks files under the old path, avoid
`git add -A` and `git commit -a`, which can stage or commit their deletions.

Rerun the same `migrate --apply` command after reconciling the paths. When it reports there are
no tracked old paths to rewrite, review what is staged at the new path before committing. The
pending marker clears once all follow-up steps finish.

## Move shared config separately

The project command does not move credentials, profile or registry configuration. You can keep using the selected legacy config, so this step can wait until every client
using it has been upgraded. Stop all relevant runtimes and installers first. Unset `RBOOK_CONFIG_DIR` and
`CMOS_CONFIG_DIR`; this command moves only the default shared folder.

```sh
npx --prefer-offline -y @aquex/reasonbook@4.18.0 migrate --config
npx --prefer-offline -y @aquex/reasonbook@4.18.0 migrate --config --apply
```

It moves `~/.config/cmos-mcp` to `~/.config/rbook`, preserving filenames and creating
backups of the config databases. It refuses two existing config folders or an installed
legacy client that still needs the old location. Do not combine `--config` with
`--project` or `--docs-only`.

## Refusals and interrupted work

Read the reported paths and reason. Close the named process, update the remaining old
client, or resolve the reported path conflict before retrying the same `--apply` command.
Do not delete migration guards or journals to force a move. If a process crashes during
cutover, a later apply checks that the previous owner is gone and recovers the interrupted
move. Recovery refuses to overwrite an unexpected file or directory.

If the old folder appears again while the record is being moved, usually because an agent session
wrote under the `cmos/` path it read before, a move that goes ahead names it in its result: put its
files into `rbook/` and remove it. A move that refuses then cannot rename the record back, and leaves
it under `rbook/` with the guard. Move the stray folder aside, run the same `--apply` command again
(recovery renames the record back and the move is tried once more), then put the stray folder's
files into the record folder, wherever it now is. An edit made to the record's own `.gitignore`
during a move that refuses is kept, and the refusal names the file. A file that appears under the store's old
name in `rbook/db/` is another program's database, not the record's: inspect it and move it aside
before retrying. When a refusal cannot undo itself this way, the root `.gitignore` keeps the `/rbook/`
lines the move added, which the refusal names; remove them if the record stays in `cmos/`.

An interrupted move and its retry can each leave a backup. The receipt names the earlier backup at
the path where it survives. A refusal also names matching ancestor ignore rules it can still see
and says when it can verify an addition. A successful retry reports a preserved edit at its current
record path.

A failure after the project move can leave the new store intact with
`.rbook-migration-pending.json`. Restore the missing precondition and rerun the project
apply command to finish its recorded follow-ups; the database is not moved again.

For a linked dashboard project, the follow-up verifies the stored dashboard ID, slug
and ownership, then updates that existing project's local database path. It does not
create another project or upload the database. Unavailable credentials, an unverified
incumbent or a rejected path update leaves a pending retry. Config recovery similarly
uses `migrate --config --apply`; its recovery files are under `~/.config`.
