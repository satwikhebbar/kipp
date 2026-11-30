# Issue #117 · Trust approved catalog meals for packed-slot suitability

Toast with Chocolate Syrup was selected for `snack1` from an established
catalog record that approved the slot and marked the meal suitable and dry.
Hydration accepted the selection, but the semantic packing check rejected it.
The same meal was correctly rejected for `snack2`, which the record did not
approve. Both outcomes should follow the catalog when the selected meal keeps
its catalog composition. [GitHub issue #117](https://github.com/satwikhebbar/kipp/issues/117)

## Decision

Apply catalog packing approval to a cell when the current selection resolves
to an established definition, the record approves the effective packed slot,
and hydration produces the definition's baseline ingredients. Run semantic
packing checks for the other packed cells after deterministic validation passes.

| Selection | Packing check after deterministic validation |
| --- | --- |
| Established ID with unchanged ingredients and an approved effective slot | Use the record's packing attributes |
| Established ID with an added permitted ingredient choice or an actual ingredient substitution | Classify the resolved meal |
| Fresh proposal or selection of an existing provisional ID | Classify the resolved meal |
| Cell inherited from the revision base without current selection data | Classify the retained meal |

Treat case, whitespace and singular/plural differences recognized by
`normalizeIngredient` as the same ingredient. Compare the ordered, normalized
resolved ingredients with the definition's normalized required ingredients.
An alias that hydration does not use because the required ingredient is
directly available leaves the meal unchanged. An applied alias that changes
the normalized ingredient triggers semantic review because the inventory
mapping comes from the model. Optional prior-night prep changes the work
schedule without changing the ingredients. Its existing deterministic limits
still apply.

## Implementation

1. In `src/meal-planning/hydration.ts`, record the day and slot of each packed
   cell whose established-ID selection, hydrated ingredients and catalog
   checks meet the rule above. Reuse the definition resolved from the trusted
   profile after session-reference resolution. Reuse `mealDefinitionFitsSlot`
   and `effectiveMealSlot`, including the established half-day quick-snack
   rule. Require `packedFood.suitable` and, where the effective slot requires
   it, `packedFood.dry`. Generate this evidence only for successful hydration.
2. Carry the trusted positions as transient metadata in
   `MealPlanHydrationResult` and through `MealPlanSelectionEvaluation`.
   For a revision, carry the positions from the submitted patch only.
   Omitted cells retain their server-owned hydrated content and existing
   semantic packing checks, since the saved `MealCell` lacks selection
   identity. The model wire contract and persisted plan shape stay as they
   are.
3. In `src/agent/meal-planning-session.ts`, have `packedMealChecks` omit
   the trusted positions. Remove the dish-name catalog lookup and its
   `matchingCatalogEntry` question field from the packing classifier. For
   cells requiring review, use the actual resolved ingredients and the
   effective slot context. The Decisions implementation maps packing answers
   to submitted questions, so trusted cells receive no packing verdict even
   when another check triggers a batch.
4. Use the existing shared classification path for `evaluate_meal_plan`
   and `propose_plan`, for full selections and revision patches. Both run
   deterministic hydration and evaluation first, including slot eligibility,
   packing attributes, cook-time limits, dietary exclusions, inventory and
   prep constraints. Keep the filtered packing checks in the existing cache
   key alongside the candidate, policy and feedback evidence. A proposal
   whose provenance changes the packing questions must be evaluated with
   those questions even when the hydrated grid looks the same. Keep the
   existing fail-closed behavior for required packing checks and preserve
   easy-buy, persistent-policy and feedback checks in the same batch.

## Regression coverage

- Drive both agent tools with a server-provided catalog reference for Toast
  with Chocolate Syrup. Assert acceptance in `snack1` and inspect the
  classifier request to verify that the toast has no packing question.
  Exercise this in a mixed batch that still checks another meal or grocery.
  Submit the same reference in a configured `snack2` and assert
  `slot_unsuitable` before classification.
- Exercise a genuinely new packed proposal with structured claims of
  suitability and dryness. Assert that the classifier receives the proposed
  ingredients and that an unsuitable verdict blocks the plan. Exercise
  provisional ID reuse as well.
- Select the same established meal with a permitted added ingredient and
  with an applied alias that changes an ingredient. Assert that each sends
  its actual ingredients for review and that an unsuitable or unverifiable
  verdict blocks acceptance. Check that normalization-only spelling changes
  and unused aliases preserve trust.
- Exercise deterministic rejection for incompatible dryness, cook time
  (including a half-day cap), and a configured dietary exclusion. Update
  the Paniyaram half-day fixture to verify trust when the established
  quick-snack rule applies and all packing facts pass.
- Cover a revision with a trusted replacement beside a retained packed cell
  that still requires classification. Exercise a change between evaluation
  and proposal so a passing evaluation cannot authorize a proposal with
  different packing evidence. Update existing batching, classifier-outage
  and proposal-gate fixtures to include eligible semantic questions where
  those tests depend on one.

## Implementation iteration and validation

1. Implement the hydration evidence and shared session gate together with
   the regressions. Run the focused agent, evaluation and classifier tests,
   then `pnpm check`. Use fixture data and mocked Decisions answers so
   validation can run offline.
