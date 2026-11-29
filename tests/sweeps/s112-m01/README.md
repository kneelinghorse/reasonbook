# Sprint 112 M01 class sweep

Starting tree at `05cd39cd`, before edits. Each count is the number of lines returned by the
corresponding command.

```sh
git grep -nI -E 'drafts settle' 05cd39cd -- src plugins
git grep -c 'throw new Error(' 05cd39cd -- src/cli/private-settle.ts
git grep -nI -i 'underlying question\|normal decision question\|resolve any open choice\|normal recording workflow' 05cd39cd -- . ':!rbook' ':!tests'
```

- **7 settle references.** Change the refusal, reminder, digest and skill. Leave the non-decision
  note in `drafts-unkept-notes.ts` and the two command usage lines in `private-settle.ts` and
  `usage.ts` as usage. The revised CLI usage error adds the `Usage:` prefix.
- **34 throws in the private CLI.** The 4.13.0 candidate query and the generic catch concealed
  why a selected decision failed. The new explanation evaluates the selected row first, with the
  same eligibility and matcher checks.
- **6 lines that send a settled or refused question back to the operator.** All are revised,
  spanning `private-settle.ts` at lines 98, 298, 335 and 378 and the record-decision skill at
  lines 130–131. The post-edit scan returns **0** with the same pathspec and the ref omitted.
  The pathspec excludes the private record and tests, where the old wording can occur in
  historical evidence or a negative assertion.

The separate sweep of bare `reasonbook <verb>` lines, using Probe S §D's predicate at
`05cd39cd`, returned **242**. It is outside this repair and has a carry-forward in the sprint
record.
