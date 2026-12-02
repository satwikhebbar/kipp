# Live-test selection

Use this table alongside the Lefthook checks when a diff changes behavior that
depends on a real model or provider. Start with one existing scenario per affected
behavior. If one scenario covers several changes, run it once.

| Diff changes | Live check |
| --- | --- |
| Meal-planning prompts, tool schemas, clarification, plan evaluation, or revision behavior | Run the matching [meal scenario](../src/__contract__/deepseek-meal-planning.contract.test.ts) with `pnpm test:meal-contract:one '<unique scenario name fragment>'`. For vague revision feedback that should ask which improvement matters, use `R06:`. |
| Calendar native tools, clarification, proposal handling, or recurrence | Run the matching [Calendar case](../src/__contract__/deepseek-calendar.contract.test.ts) with `pnpm test:provider-contract -t '<case name>'`. |
| Calendar, LinkedIn, or Notes prompts or model-facing workflow orchestration | Run the affected [workflow journey](../src/__contract__/workflow-sanity.contract.test.ts) with `pnpm test:workflow-sanity:live -t '<journey name>$'`. For the unscheduled Notes journey, use `notes$`. See [workflow sanity setup](workflow-sanity-testing.md#real-model-checks). |
| OpenRouter Decisions request shape, answer types, or response handling | Run the matching [Decisions case](../src/__contract__/luna-decisions.contract.test.ts) with `pnpm test:decisions-contract -t '<case name>'`. |
| OpenRouter usage-cost parsing or reporting | Run the matching [usage-cost case](../src/__contract__/openrouter-cost.contract.test.ts) with `OPENROUTER_COST_CONTRACT=1 pnpm exec vitest run src/__contract__/openrouter-cost.contract.test.ts -t '<case name>'`. |
| Substack article-to-idea generation, including inputs or tools supplied to the model | Run the [Substack idea contract](../src/__contract__/substack-idea-generation.contract.test.ts) with `SUBSTACK_EVAL=1 pnpm exec vitest run src/__contract__/substack-idea-generation.contract.test.ts`. |
| Shared provider adapters, model selection, routing, or tool-call parsing | Trace the affected callers and use the rows above to select one representative case per changed provider or request path. |
| Docs, test discovery, or persistence changes that preserve model inputs and outputs | Use the relevant deterministic checks. Record `Not applicable` for live verification if the handoff asks for it. |

## Author verification

In the handoff's `Verification` section, record the affected behavior, selected
scenario, exact command, result, and tested revision. Use `Passed`, `Failed`,
`Blocked`, or `Not applicable`. Confirm that the selected scenario executed before
recording a pass. If credentials, provider access, or a suitable scenario are
missing, record the blocker and the deterministic evidence available.

## Reviewer check

Apply the table to the submitted diff and check that the author's scenario covers
the changed behavior. If coverage is missing, name the scenario and the behavior
it should verify. If a live run fails, use its available logs or transcript to
diagnose the failure, verify the correction with deterministic coverage, then run
one targeted live confirmation.
