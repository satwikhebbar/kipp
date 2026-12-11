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

## Scenario IDs

Use these IDs in TARS handoffs. Keep each ID tied to the same behavior when
a test title changes. When adding a live scenario, define its ID and selector
here. Use an exact, unique selector and confirm the scenario executed.

- **Meal planning.** Use `meal:<case-code>` with the existing case code in the
  title, preserving its case and any slash. For example, use `meal:R06` for
  `R06:` and `meal:R01/R04` for the combined `R01/R04:` case.
- **Workflow sanity.** Use `workflow-sanity:linkedin`,
  `workflow-sanity:calendar`, `workflow-sanity:notes`,
  `workflow-sanity:notes-scheduled`, and `workflow-sanity:notes-relative`.
  Their selectors are `linkedin$`, `calendar$`, `notes$`, `notes scheduled$`,
  and `notes relative$`, respectively.

| ID | Case name |
| --- | --- |
| `calendar-native:virtual-guest-clarification` | preserves the virtual meeting and named guest across a scheduling clarification |
| `calendar-native:focused-clarification` | returns a focused clarification through needs_user_input |
| `calendar-native:underspecified-recurrence` | does not invent a first date or cadence for an underspecified recurrence |
| `calendar-native:one-off-proposal` | evaluates and authorizes an explicit one-off proposal |
| `calendar-native:dotted-time` | preserves a dotted explicit time in the candidate |
| `calendar-native:untimed-candidate` | submits an untimed candidate for deterministic availability selection |
| `calendar-native:supported-recurrence` | classifies and authorizes a supported recurrence without raw RRULE input |
| `calendar-native:ordinal-weekday` | preserves a monthly weekday as an ordinal-weekday anchor |
| `decisions:answer-types` | answers noul, choice, and score questions in one request |
| `decisions:batched-classification` | classifies an ordinary staple and a dried fruit in one batched call |
| `openrouter-cost:generator` | returns a positive cost through the generator |
| `openrouter-cost:workflow-tool-client` | returns a positive cost through the workflow tool client |
| `substack-ideas:grounded-candidates` | extracts grounded candidates from a published RSS article |

## Author verification

Record the affected behavior, scenario ID, exact command, result, and tested
commit in `## Verification`. A `Passed` result requires evidence that the named
scenario executed. For TARS, also include the structured `live_test_results`
list in the handoff. Use `Not applicable` when the cumulative change requires
no live scenario.

When developer action is needed for a required check, use the TARS human-input
flow. Describe the blocker, wait for help, record the intervention, and rerun
the required scenario. Report the blocker and any available deterministic
evidence if a check remains blocked.

## Reviewer check

Apply the table to the cumulative change. List newly required scenario IDs in
the TARS verdict and carry earlier requirements forward. Identify the scenario
and behavior for any missing coverage, including cases the author needs to
add or extend. Approve only after the author reports a pass for every required
scenario on the commit under review.
