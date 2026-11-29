# Sprint 112 M05 open next-step presenters

Before editing, this predicate returned 24 physical lines in six tracked TypeScript files at
`4c591c50`.

```sh
git grep -n -E '(working_memory|workingMemory|working)[^;]{0,40}next_steps|when_we_resume' 4c591c50 -- 'src/*.ts' 'src/**/*.ts'
```

- Change `rbook-context-view.ts:565` and `rbook-agent-onboard.ts:1365–1366`. They present
  live next steps using historical context arrays. The same onboard expression reads
  `content.next_steps` on line 1367, which is a known miss of the predicate and also changes.
- Keep the ten matches in `context-retention.ts` and five in `rbook-context-condense.ts`.
  They maintain the historical documents.
- Keep the five matches in `rbook-session-complete.ts` and one in `rbook-sprint-complete.ts`.
  They write or reconcile the historical document fields.

Review and the digest already select the open table rows in `digest-work.ts`. The change
shares that selection while preserving each surface's display size and the full context
documents. The predicate sees field spellings in the declared TypeScript paths. It can miss
other names and does not count callers that delegate the table read to a helper.
