# Neutral fixture names

At `4c591c50`, before any fixture changed, the census read each tracked valid UTF-8 file without a NUL
under `tests/`, excluding `tests/sweeps/`. It counted a physical line once regardless of how many names
it contained. There were 831 eligible files and zero encoding exclusions.

The P793U union found 509 matching lines in 49 files. The other-project arm contributed 331 lines
in 39 files. The eight named address lines contributed eight more to that arm, including a legacy
scheme twin outside the original union. The resulting guard population was 339 lines in 40 files.

The new guard was introduced with 32 retained comment keys. Its first run refused the remaining
307 lines in 26 files. The path-and-exact-text multiset for the union and named address lines
matched the planning baseline `a4926731`; four additional test files contributed no hit. Of the
171 raw owner-only lines outside the scoped predicate, 169 stay byte-identical. The other two
assemble an old target slug across a template expression and follow their renamed fixture while
keeping the owner. The fixture rename changes the path key for one retained comment and keeps
its text hash.

Run the census on either revision using the clean checkout and a revision argument. With the
revision omitted it scans Git-tracked files in the current working tree.

```sh
node tests/sweeps/s112-m05/neutral-project-census.cjs "$PWD" 4c591c50
node tests/sweeps/s112-m05/neutral-project-census.cjs "$PWD"
```

The guard reads its pattern and the retained path plus SHA-256 keys from
`neutral-project-fixtures.json`. A key permits one physical occurrence of that exact text in that
file. The previous source arm keeps its published pattern.

After the rename, the same scoped predicate finds 32 physical lines in 22 files, all retained
comments. It finds zero fixture matches and zero named address lines. The raw P793U union also
contains owner-only lines that now use the neutral replacement slugs.

| Matching fixture file                                  | Lines to change |
| ------------------------------------------------------ | --------------: |
| `tests/cli/migrate-docs-rules.test.ts`                 |              13 |
| `tests/e2e/message-address-collision.e2e.ts`           |               2 |
| `tests/integration/fail-closed.test.ts`                |               1 |
| `tests/integration/multi-project-attribution.test.ts`  |              16 |
| `tests/integration/p0-stage1-as-foreign-root.test.ts`  |              15 |
| `tests/integration/roots-priority.test.ts`             |              13 |
| `tests/integration/server-install-not-default.test.ts` |               1 |
| `tests/integration/whoami.test.ts`                     |              24 |
| `tests/scripts/repair-unknown-project.test.ts`         |              10 |
| `tests/tools/rbook/dashboard-client.test.ts`           |              12 |
| `tests/tools/rbook/decision-citations.test.ts`         |               5 |
| `tests/tools/rbook/formatter-warnings.test.ts`         |               2 |
| `tests/tools/rbook/messaging-integration.test.ts`      |              25 |
| `tests/tools/rbook/owner-resolution.test.ts`           |              32 |
| `tests/tools/rbook/project-identity.test.ts`           |               5 |
| `tests/tools/rbook/rbook-decisions-record.test.ts`     |               1 |
| `tests/tools/rbook/rbook-message.test.ts`              |              52 |
| `tests/tools/rbook/rbook-sprint-carry-forward.test.ts` |              17 |
| `tests/tools/rbook/record-link-extractor.test.ts`      |               7 |
| `tests/tools/rbook/registration-create-only.test.ts`   |              37 |
| `tests/tools/rbook/sharing-preconditions.test.ts`      |               1 |
| `tests/tools/rbook/snapshot-diet.test.ts`              |              11 |
| `tests/tools/rbook/spin-out-citation-spans.test.ts`    |               2 |
| `tests/tools/rbook/spin-out-citations.test.ts`         |               1 |
| `tests/tools/rbook/stored-time.test.ts`                |               1 |
| `tests/tools/rbook/suggestion-oracle.test.ts`          |               1 |

The rename also updates semantic twins outside the predicate, including an address assembled with
an interpolated scheme, the case and space variants passed to normalizers, and the paired names
and slugs in directory entries. The two protections for the renamed test follow its new filename.
The historic source filename in the rename manifest remains its provenance.

Alternate aliases and strings constructed across lines are outside this predicate. The field's
untouched names include Synthesis Workbench, Shopify-Forge, DeepSearch, System.systems, Aquex Mcp
and the public organizational names. The published dashboard host, npm scope and GitHub destination
stay. The original probe's other-project fixtures and conclusions remain in the planning record.

Later change: s114-m07 (2026-12-02) moved one retained comment in
`tests/tools/rbook/registration-create-only.test.ts` to module scope and reworded it without the
name, so its key left the ledger: 31 retained comment keys.
