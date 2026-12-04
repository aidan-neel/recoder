# Review process docs for agents

Reader: an AI agent that has to understand, operate, change or evaluate Recoder's review. Every statement here was checked against the code on this branch. File paths are repository-relative.

## Read in this order

| File                                 | Read it to                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| [pipeline.md](pipeline.md)           | follow one review stage by stage: entry function, types, drops, tests           |
| [models.md](models.md)               | see how model calls are resolved, locked, limited and recorded                  |
| [description.md](description.md)     | see how pull request descriptions and change groups are generated and stored    |
| [configuration.md](configuration.md) | find every environment variable the server reads and which are experiment flags |
| [benchmark-overview.md](benchmark-overview.md) | get the idea of the benchmark and the current results                |
| [evaluation.md](evaluation.md)       | measure a review with the benchmark and compare reports validly                 |
| [operating.md](operating.md)         | run one review locally, end to end, through the API                             |
| [cli.md](cli.md)                     | run a review from the `recoder` command line, with no server, and install its agent skill |
| [glossary.md](glossary.md)           | look up a term and the file that defines it                                     |

Find a term first in the glossary, then open the file it names.

## Map of the pipeline

The entry point is `runAdaptiveReview` in `apps/server/src/review/pipeline/harness/run.ts`. By default it dispatches to a tuned native CLI session and a second residual discovery session; see [configuration.md](configuration.md) for requirements and fallback. The stages below describe the previous pipeline (`RECODER_REVIEWER_MODE=current`); [pipeline.md](pipeline.md) has its details and types.

| Stage                                    | Entry file                                                 | Output type                                   |
| ---------------------------------------- | ---------------------------------------------------------- | --------------------------------------------- |
| Trigger and lifecycle                    | `apps/server/src/commands/pipeline.ts`                     | `ReviewStatus`, `ReviewOutcome`               |
| Checkout and sandbox                     | `apps/server/src/review/pipeline/harness/sandbox-setup.ts` | `ReviewRevision`, `BaselineResult`            |
| Inventory and change model               | `apps/server/src/review/pipeline/inventory.ts`             | `ReviewInventory`, `ChangeModel`              |
| Intent                                   | `apps/server/src/review/pipeline/harness/intent-stage.ts`  | `ChangeIntent`                                |
| Reviewer slices and briefs               | `apps/server/src/review/pipeline/harness/unit-stage.ts`    | `ReviewUnit`, `UnitBrief`                     |
| Reviewers, subagents                     | `apps/server/src/review/pipeline/harness/pool.ts`          | `ReviewerOutput`, then `CandidateFinding`     |
| Variant (flag `RECODER_REVIEW_VARIANT`)  | `apps/server/src/review/pipeline/variants/stage.ts`        | `ReviewUnit`, `SpecialistPlan`                |
| Obligations (flag `RECODER_OBLIGATIONS`) | `apps/server/src/review/pipeline/obligations/stage.ts`     | `ObligationReport`                            |
| Detectors                                | `apps/server/src/review/pipeline/harness/quality-stage.ts` | `DetectorResult`                              |
| Validation and repair                    | `apps/server/src/review/pipeline/consolidate.ts`           | `CandidateFinding`, `CandidateRepair`         |
| Verification                             | `apps/server/src/review/pipeline/harness/verification.ts`  | `FindingVerification`, `BaseComparisonResult` |
| Consolidation, publication               | `apps/server/src/review/pipeline/harness/consolidation.ts` | `Finding`, `ReviewFunnel`                     |
| Feedback and history                     | `apps/server/src/review/guidelines/learned/decision-learning.ts` | `FindingDecision`, `LearnedRuleProposal`, `FindingHistory` |

Reviewers, detectors and verifiers overlap in time. Verifiers take each candidate as it is reported.

## Invariants to keep when you change the pipeline

These come from `AGENTS.md` and from conventions visible in the code.

- Files stay under 500 lines, tests included. Split along real seams and keep the original path as the entry.
- Comments are JSDoc (`/** ... */`) only. No `//` comments.
- Tests live under `apps/server/tests/`, mirroring `apps/server/src/`. Write one for a parser of outside input, a security boundary, concurrency or retry logic, persisted state, or a bug you fixed. Use fake models and a temporary `RECODER_DATA_DIR`. Never call a real model in a unit test.
- No dead or duplicated code. `bun run deadcode` must pass.
- An experiment flag defaults off. With it unset, the review must behave exactly as before. `obligationsOn` in `apps/server/src/review/pipeline/obligations/config.ts` and `testStrengthOn` in `apps/server/src/review/pipeline/test-strength.ts` show the pattern. The flags are listed in [configuration.md](configuration.md).
- Add a stage test next to the stage you change, in `apps/server/tests/review/pipeline/`. Name the `stoppedAt` reason a new drop records, and keep `DropStage` in `packages/shared/src/review.ts` in step.
- Use bun only.

Checks while you work: `bun run --filter @recoder/server check`, `test` and `lint`. Before you finish: `bun run verify` from the root, which runs those for every package you touched plus `deadcode`, and is what CI runs.

## Do not

- Do not read or print the settings or token files in the data directory.
- Do not put private evaluation data in the repository.
- Do not stop servers you did not start. Stop yours by pid.
