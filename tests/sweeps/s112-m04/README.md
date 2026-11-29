# Sprint 112 M04 Claude plugin scope claim

Before editing, the tracked runtime, teaching and test paths at `ec7fad8c` yielded four
lines for the following predicate.

```sh
git grep -nIiE 'in any project|user install.*every project|user install.*everywhere' ec7fad8c -- src docs plugins tests rbook-seed README.md CHANGELOG.md
```

- `src/cli/doctor-checks-clients.ts:254` changes the user-off summary to report the scope
  and the project exceptions Doctor read.
- `src/cli/doctor-checks-clients.ts:186,219` describe the historical scope assumption.
  The comments will identify the legacy checks that retain it.
- `docs/migrating-from-cmos.md:142` explains when to run the record move. It stays because
  the sentence concerns record layout and has no plugin-enablement claim.

This phrase sweep covers the quoted claim and nearby scope comments. It cannot detect
other wording or implementation assumptions. The design separately retains the
existing both-editions, manual-server and duplicate-server checks and migrate's guard.
