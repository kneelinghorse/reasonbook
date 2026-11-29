# Sprint 112 M05 sharing and member remedies

Before editing, the following command counted 13 matching physical lines across all
tracked paths under `src/` at the actual mission base.

```sh
git grep -n prepareForSharing 4c591c50 -- src
```

| Location at the base                       |   Lines | Disposition                                                                                                        |
| ------------------------------------------ | ------: | ------------------------------------------------------------------------------------------------------------------ |
| `src/referee/copies.ts`                    |  11, 75 | Keep import and host migration. It prepares an existing referee store.                                             |
| `src/tools/rbook/record-fresh-copy.ts`     | 22, 401 | Keep import and copy preparation. It makes the existing source shape ready on the new copy.                        |
| `src/tools/rbook/record-import.ts`         | 25, 244 | Keep import and import preparation. It handles a supplied record before use.                                       |
| `src/tools/rbook/record-share-action.ts`   | 15, 113 | Keep import and readiness step. The share entry point additionally seeds identity before taking the first replica. |
| `src/tools/rbook/record-share.ts`          |     106 | Keep the engineering comment identifying the preparation step.                                                     |
| `src/tools/rbook/record-share.ts`          |     114 | Change the final share guard's user-visible remedy.                                                                |
| `src/tools/rbook/replica-identity.ts`      |     234 | Change the replica identity guard's user-visible remedy.                                                           |
| `src/tools/rbook/schema-migrations.ts`     |    2642 | Keep the engineering comment explaining the readiness check.                                                       |
| `src/tools/rbook/sharing-preconditions.ts` |     147 | Keep the shared precondition function.                                                                             |

The method coverage inventory is the six entries of `HOST_REMEDIES` at
`src/referee/member-answer.ts:23-48` at the same base. The `COPY_TOO_OLD` entry's owner
command applies to `moveBack`. The member `answerJoin` and `admitSuccessor` calls carry
the corresponding reader gate remedy. The other five entries still give the caller
the existing owner or dashboard-operator action. The map count excludes the generic
safe fallback and the member-facing refusal codes.

`git grep -in 'created first' 4c591c50 -- src` returns one physical line in
`src/tools/rbook/record-notices.ts:88`. It changes to describe the record's intake
order. The predicate covers that literal claim, not alternate phrasings of timing.
