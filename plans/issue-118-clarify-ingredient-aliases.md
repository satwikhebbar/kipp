# Issue #118 · Clarify ingredient availability aliases and improve errors

[GitHub issue #118](https://github.com/satwikhebbar/kipp/issues/118)

## Current behavior

`hydrateMealPlan` looks up the full normalized ingredient spelling in weekly inventory, the pantry baseline, or easy buys. It validates explicit alias pairs before resolving ingredients, so an invalid alias can reject a meal even when the target already has a direct match. In the reported example, `poha` → `flattened rice` fails the source lookup when the pantry lists `flattened rice (poha)`. That pantry entry alone does not establish a direct match for either shorter spelling. The direct-match case needs its own fixture with the selected ingredient actually present under the same normalized spelling.

## Planner instructions

Update the ingredient guidance and selection example in `src/agent/meal-planning-session.ts` together. Teach the planner to check for a direct normalized match first and omit `ingredientAliasesUsed` for any ingredient already covered. For an unresolved ingredient, copy the full spelling of a real available entry into `availableIngredient` and the selected meal's required ingredient spelling into `definitionIngredient`, only when confident they denote the same ingredient. Keep the existing support for a target that is an explicitly selected, permitted ingredient choice. For initial plans the source can also be a submitted easy buy. For revision patches it can be an easy buy from the active plan, with shopping-list recalculation still handled by the server.

Keep localized naming guidance for user-facing prose and for newly authored ingredient names where the planner controls the spelling. Existing catalog names and ingredient choices use their supplied spellings. Display wording does not require an alias or availability-data edits. Use the reported `poha` pair to show the invalid shortened source, a direct match to show when to omit the alias, and `rajma` → `kidney beans` as a valid example when both entries are present in their respective lists and the target has no direct match.

## Alias feedback

In `src/meal-planning/hydration.ts`, report the failed condition in the existing `invalid_ingredient_alias` detail, retaining the submitted pair, day, and slot. Give one deterministic reason per pair, checking for a blank normalized source or target, a source absent from the eligible entries, a target outside the meal's required ingredients and selected permitted choices, a duplicate normalized target, and a reused normalized source. At the tool input boundary in `src/agent/meal-planning.ts`, make the existing duplicate-source error identify the repeated `availableIngredient` field and spelling. Keep the existing error path for that rejected wire input.

For an absent source, first check whether the selected target resolves directly. If so, show the available spelling and tell the planner to remove the alias. Otherwise, scan the original eligible entry names for a single clearly related spelling of the submitted source. Limit suggestions to simple entries of the form `base (label)` where the whole base or whole label matches the normalized source. For `poha`, the feedback can say that the available list contains `flattened rice (poha)` and to use its full spelling only if it is the same ingredient as the selected target. Deduplicate identical spellings and omit the hint for ambiguous matches or entries explicitly marked unavailable. Quote the spelling as data and omit hints for names containing control characters, line breaks, or unusually long text. Do not include inventory notes or list unrelated entries.

Use the hint only in the error detail. Preserve the normalizer, direct-match precedence, alias acceptance rules, resolved ingredient spellings, and shopping-list reconciliation. In particular, a valid but unnecessary alias still receives the existing direct-match precedence. Both initial and patch evaluations already surface hydration details through `evaluate_meal_plan`, and `propose_plan` still rejects candidates that fail hydration. A structured synonym or display-name model can be considered separately if a future requirement calls for it.

## Implementation iteration

1. Update the planner guidance and alias diagnostics together. Add focused coverage in `src/__tests__/meal-planning-evaluation.test.ts` and exercise the planner-facing feedback in `src/__tests__/meal-planning-agent.test.ts`.

## Verification

- Recreate `poha` → `flattened rice` with `flattened rice (poha)` as the sole relevant pantry spelling. Assert that strict hydration rejects the submitted source, gives the full spelling as a conditional hint, and still requires an explicit valid alias when the names differ. Use a separate fixture where `flattened rice` is actually available to check the advice to remove the bad alias and verify the alias-free retry hydrates directly.
- Retain the inventory-to-catalog `Rajma` → `Kidney Beans` regression and the pantry `rava` → `semolina` regression. Verify that a successful alias keeps the original available spelling in the hydrated meal, and that a direct match wins when both a direct match and a valid alias exist.
- Check the distinct blank, missing source, invalid target, duplicate target, and reused source details, including an exact duplicate at the wire boundary. Cover a valid selected choice target and hint suppression for ambiguous and unavailable entries. Assert stable codes and cell coordinates along with the distinguishing text.
- Use the agent test harness to verify that the evaluation tool returns the actionable failure and that an invalid alias blocks proposal acceptance. Exercise the patch evaluator with a source from the active plan's easy buys and confirm omitted cells are preserved.
- Run `pnpm exec vitest run src/__tests__/meal-planning-evaluation.test.ts src/__tests__/meal-planning-agent.test.ts`, then `pnpm check`.
