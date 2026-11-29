# Sprint 112 M03 decision evidence sweep

Starting tree `983f5e55` before the teaching edit. The predicate counts matching lines in tracked
text under the four named paths, including comments.

```sh
git grep -nIi tracelab 983f5e55 -- src plugins rbook-seed docs | grep -i evidence
```

The command returns 17 lines. Six long-form descriptions now teach local decision links, and
eleven lines remain matches. Run the same command without the commit argument to check the
remaining matches.

| Starting sites                                     | Matching lines | Change                                                                                  |
| -------------------------------------------------- | -------------: | --------------------------------------------------------------------------------------- |
| `src/tools/rbook/rbook-decisions.ts:223,321`       |              2 | Teach the local decision reference on the record validator and tool definition.         |
| `src/tools/rbook/rbook-session-capture.ts:247,362` |              2 | Teach the relation on the decision-capture validator and definition.                    |
| `src/tools/rbook/rbook-session.ts:188,328`         |              2 | Teach the relation on the session validator and tool definition for the capture action. |

| Remaining starting sites                                                                     | Matching lines | Reason                                                                                                                  |
| -------------------------------------------------------------------------------------------- | -------------: | ----------------------------------------------------------------------------------------------------------------------- |
| `docs/specs/phase2-pg-mirror-schema.md:141`                                                  |              1 | Historical mirror specification comment.                                                                                |
| `rbook-seed/db/schema.sql:207`, `src/tools/rbook/schema.ts:312`                              |              2 | Synchronized comments name both TraceLab and local decisions. The column stays `TEXT`.                                  |
| `src/intelligence/cross-store-queries.ts:163`                                                |              1 | Comment for the existing TraceLab co-citation reader.                                                                   |
| `src/tools/rbook/rbook-decisions-list.ts:74`, `src/tools/rbook/rbook-decisions-search.ts:64` |              2 | Comments on stored evidence returned by list and search. Those surfaces retain their current behavior.                  |
| `src/tools/rbook/rbook-message.ts:385,488`                                                   |              2 | Message evidence descriptions. The decision relation applies to decision recording and capture.                         |
| `src/tools/rbook/rbook-session-capture.ts:243,356`                                           |              2 | Inner identifier descriptions give TraceLab as an example. The array description supplies the decision identifier form. |
| `src/tools/rbook/relevance-surfacing.ts:59`                                                  |              1 | Comment on the existing evidence JSON field. It does not teach how to record a decision.                                |

The record-decision skill's earlier evidence restriction spans two lines and falls outside the
line predicate. The skill, method page and Builder seed guide now teach the relation explicitly.
`TOOL_REFERENCE.md` renders the new descriptions during the build.
