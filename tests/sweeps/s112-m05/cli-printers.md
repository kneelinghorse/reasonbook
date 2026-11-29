# Sprint 112 M05 CLI refusal printers

The pre-edit census counts matching physical lines in tracked `src/cli` at
`4c591c50fc172db78b63b743b5349e6405b66f17`. Run each command on that ref and pipe
its output to `wc -l`.

```sh
git grep -nE '\.error(\?|!)?\.message' 4c591c50 -- src/cli
git grep -n 'JSON\.stringify(' 4c591c50 -- src/cli
git grep -nE 'error instanceof Error \? (error|err)\.message' 4c591c50 -- src/cli
git grep -nE 'format[A-Za-z]+ForLLM\(' 4c591c50 -- src/cli
```

| Predicate, in order above  | Planning ref `a4926731` | Build base `4c591c50` |
| -------------------------- | ----------------------: | --------------------: |
| P1, result error messages  |                      29 |                    28 |
| P2, JSON encoding          |                      49 |                    50 |
| P3, caught error messages  |                      22 |                    22 |
| P4, formatted tool answers |                       2 |                     2 |

Compared by file and matched text with line numbers removed, P1 loses the old
registration lookup exception in `private-settle.ts`. P2 gains an evidence quote of a
fixed edition name from `doctor-checks-claude-project.ts:125`. P3 replaces one
`private-settle.ts` line with the handler's new catch; its path refusal is fixed text
and SQLite exceptions print their code. P4 is identical.

## Sites to change

| Build-base site under `src/cli`                    | Guard              | Census witness                 |
| -------------------------------------------------- | ------------------ | ------------------------------ |
| `commands.ts:280`, capture validation              | `boundErrorFields` | P2                             |
| `decisions.ts:54`, record validation               | `boundErrorFields` | P2                             |
| `decisions.ts:67`, record refusal in either format | `boundErrorFields` | P2 and P4                      |
| `feedback-fixes.ts:52`, fix refusals               | `boundErrorFields` | P2                             |
| `rename.ts:114`, including retry text              | `boundErrorFields` | P2                             |
| `commands.ts:482`, init refusal                    | `oneLine`          | P1                             |
| `sync.ts:276`, join file refusal                   | `oneLine`          | P3                             |
| `migrate.ts:174`, missing record file              | `boundErrorValue`  | P2 printer at `migrate.ts:362` |
| `../tools/rbook/spin-out.ts:390–391`, refusal      | `boundErrorValue`  | P2 printer at `spin-out.ts:66` |

## Other matching lines

- **P1 (27):** `dashboard.ts:28`, `feedback-fixes.ts:56`, `feedback.ts:39`,
  `import.ts:354`, `set-aside.ts:55`, `sync-moves.ts:114` and `sync.ts:84` already
  use a bound. The validation text at `commands.ts:283` and `decisions.ts:57` names
  the fields. `commands.ts:416`, `rename-local.ts:16`, `repair.ts:47,55,84,116` and
  `sync.ts:385` report store errors after store selection, or SQLite's failure to
  copy to a checked folder. `migrate-git.ts:59` names the fixed git program.
  `registry.ts:95` formats a refusal whose producer applies `oneLine`.
  `migrate-dashboard-path.ts:108,122,130,133,180,187,206,228` and `rename.ts:69`
  use dashboard responses. This sweep did not verify bounds on dashboard responses.
- **P2 (43):** `feedback.ts:35`, `import.ts:26`, `core.ts:382`,
  `lifecycle-runtime.ts:126` and `usage.ts:174` already render bounded input.
  `core.ts:195–197` serialize capped hook output. `brief.ts:53`,
  `commands.ts:114,225`, `doctor.ts:192`, `drafts.ts:115`, `signals.ts:70` and
  `stats.ts:63,74,103,166` report stored or computed data. `lifecycle-runtime.ts:116`,
  `migrate-docs.ts:177,179`, `migrate-state.ts:52` and `sync.ts:180,321,334`
  write files or compare their contents. `doctor-checks-clients.ts:34,315,316,341`,
  `doctor-checks-claude-project.ts:125`, `migrate-guard.ts:86`, `migrate-index.ts:240`,
  `migrate-open-files.ts:105`, `migrate.ts:128,322`, `recall-runtime.ts:108`,
  `rename-local.ts:100,125,153`, `rename-preflight.ts:40` and
  `transcript-scan.ts:218` quote setting names, commands, existing paths, or SQL
  values, or encode internal comparisons. `registry.ts:93` has a bounded refusal
  and a stored-path success. `rename.ts:52` constructs the retry in full so the
  refusal formatter can preserve ordinary copy-and-paste commands.
- **P3 (21):** `brief.ts:59`, `drafts-settle.ts:55`, `registry.ts:87`,
  `signals.ts:125` and `stats.ts:172` already bound the caught error.
  `core.ts:310`, `digest.ts:30`, `drafts.ts:127`, `prompt.ts:126`,
  `repair.ts:107` and `session-end.ts:36` report a store or hook failure after
  reaching internal work. `config.ts:37,75` read or write the configured author.
  `lifecycle-runtime.ts:108` translates the cause to a status. `migrate-config.ts:227`
  and `migrate.ts:71,310,365` preserve migration, recovery or argument diagnostics;
  the missing path is bounded where constructed. `private-settle.ts:388`
  preserves fixed refusals and substitutes SQLite codes. `rename.ts:104`
  contributes the cause to the bounded result. `spin-out.ts:73` handles parser
  errors outside the structured refusal. The general CLI validates its option
  names before reaching the verb.
- **P4 (1):** `commands.ts:292` formats the capture handler's answer, separate
  from its argument refusal.

The predicates miss interpolated inputs on lines without their lexical patterns.
The direct join and cross-module spin-out cases have explicit command tests.
The spin-out test also checks a filesystem error reached from a real source store
with an oversized target beneath an existing parent. That branch echoes the target
in the cause as well as in the CLI's remedy.
Other unchecked paths include store-resolution messages such as
`commands.ts:43`. This sweep does not set a size limit for success payloads,
stored content, remote replies, or unrelated diagnostics.
