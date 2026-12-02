import type {
  ClarificationExchange,
  EasyBuyClassification,
  EasyBuyClassifier,
  FeedbackCheck,
  PackedMealCheck,
  PersistentPolicyCheck,
  PolicyVerificationDiagnostic,
} from "../meal-planning/easy-buy-classifier"
import { findProhibitedEasyBuys, isKnownOrdinaryEasyBuy } from "../meal-planning/easy-buys"
import {
  cellsEqual,
  countsTowardMorningCooking,
  evaluateMealPlan,
  evaluateMealPlanSelection,
  evaluateMealPlanSelectionPatch,
  isConcretePlanFeedback,
  makeDishIdentity,
} from "../meal-planning/evaluation"
import { effectiveMealSlot, isHalfDay } from "../meal-planning/half-day"
import { normalizeIngredient } from "../meal-planning/ingredient-normalization"
import { adaptLegacyPolicy, customPolicySchema, policyClaimKey } from "../meal-planning/policy-rules"
import { resolveMealSessionReferences } from "../meal-planning/session-references"
import type {
  FailureCode,
  FeedbackItem,
  MealDefinition,
  MealGrid,
  MealPlanCandidate,
  MealPlanContext,
  MealPlanEvaluation,
  MealPlanSelectionCandidate,
  MealPlanSelectionEvaluation,
  MealPlanSelectionPatch,
  PolicyRuleResult,
  ResolvedWeekContextUpdate,
  WeeklyExceptions,
  WeeklyInventory,
} from "../meal-planning/types"
import type { ToolConversationMessage, ToolProviderClient } from "../providers"
import { ToolProviderProtocolError } from "../providers/llm"
import type { DecisionUsage } from "../providers/openrouter-decisions"
import { type AgentSessionResult, persistableAgentMessages } from "../runtime/agent-session"
import { runTools } from "../runtime/tool-runner"
import { ToolHandlerError, type ToolRegistry } from "../runtime/tools"
import {
  acceptedOutputSchema,
  createEvaluateMealPlanTool,
  MEAL_PLANNING_TOOL,
  type MealPlanComparison,
  mealPlanSelectionCandidateFromWire,
  mealPlanSelectionPatchFromWire,
  needsClarificationInputSchema,
  PROPOSE_JUSTIFICATION_MAX_CHARACTERS,
  proposePlanRevisionWireInputSchema,
  proposePlanWireInputSchema,
  type WeekContextUpdateInput,
  weekContextUpdateInputSchema,
} from "./meal-planning"

export const MEAL_PLANNING_AGENT_PROMPT = `You are a parent's meal-planning agent for school days. Interpret the parent's request and use only the provided actions to derive a meal-plan the parent will look forward to.

The context's request.kind tells you whether the request is an initial_plan or a revision.

## Initial Plan
For an initial_plan, build one complete school-week grid covering exactly the schedule days listed in the household context, never a day a weekly exception marks as a school holiday. Represent the grid as days: [{ day, cells: [{ slot, selection }] }]. For a school_closed exception, omit that day entry entirely.

## Revision
For a revision, the active plan is authoritative: submit a patch containing only the cells you are changing. Never repeat an unchanged cell or reconstruct it from a catalog id. The server recalculates easyBuys from the resulting plan; do not add, retain, or delete shopping-list items. Omit policyOutcomes unless you are replacing the whole value.
When it is a revision, keep the elapsed days' dishes unchanged unless the feedback explicitly targets them; apply changes from today onward. The household context may identify cells that need repair to satisfy newly saved profile rules, including hard ingredient exclusions or disabled prior-night prep. Replace those server-listed repair cells only from today onward; leave every other untargeted cell unchanged. If a parent reports a concrete week-state fact such as an ingredient running out, a holiday, a half day, or a schedule change, call update_week_context first. It accepts only the affected inventory items and exception additions.
Set replan false unless the parent explicitly asks to change the plan too. If replan is true, the workflow will apply the update and start a fresh revision with that context; do not submit a candidate in the same action.
Treat every submitted feedback item as the driver. Its target and any cell scope are server-owned and cannot be changed in propose_plan. A plan-wide item may change cells across days when the parent's text gives a concrete action and meal/day or destination; if it is vague — for example, "make this better" — ask one concise clarification about the decision that matters (speed, nutrition, packing dryness, preference, or inventory). Do not make an arbitrary change or treat vague feedback as satisfied by a rationale.

## Planning
Follow the exact configured days, slots, and effective coverage rules supplied in the household context. Do not add meals for unconfigured days or slots. On a half-day, include each slot marked keep, omit each slot marked omit, and apply the supplied cook-minute cap to each quick slot. A meal marked halfDaySnack may be used only in a quick slot on a half-day. A full_day exception restores the configured slots for that day this week and overrides its recurring half-day behavior.
When the household context includes school-lunch, it is packed for school and home-lunch is a separate later meal after the child returns; use the configured slot list as authoritative if those slots are absent.
School meals are always vegetarian (no meat). For each packed slot, follow that slot's configured packing suitability, dryness, and cook-minute limits; do not apply a blanket dry or no-cooking rule to every packed snack.
For home-lunch, select the vegetable curry/subzi as the meal represented in the home-lunch slot. The parent can choose the accompanying staple (plain rice or chapati) and protein dish (dal, kadhi, sambar, or another lentil-based dish) separately for now. A flavored-rice meal such as pulao or tomato rice is an explicit exception and may stand alone.
Respect the household's operating limits supplied in the context: hard dietary exclusions, unavailable weekly inventory, the per-day morning cook budget, and prior-night-prep rules.
Use the household's catalog and configured rules to plan meals; do not apply a general health preference unless it appears in the supplied household context. The context also lists the household's persistent custom policies; record one concise outcome with a short rationale for every applicable persistent legacy policy and persistent free-form rule, and never claim certainty when a policy cannot be interpreted confidently.
Build the initial grid or revision patch from meal selections. The context provides complete structured catalog records: use their listed slots, packing facts, cook minutes, prep requirement, and required ingredients rather than inferring them. Established meals use their session-local reference (such as M1) as mealDefinitionId; use only the reference shown in this session. ingredientChoices may contain only the permitted choices listed for that definition, and usesPriorNightPrep is meaningful only when prep is optional.
For an initial plan, verify every required ingredient against weekly inventory, pantry baseline, or easy buys, including easy buys submitted in this candidate. For a revision, do not select explicitly unavailable ingredients; the server adds other newly required ingredients to easyBuys after the revised plan is merged. Alias sources may come from the active plan's easy buys, which the server supplies while validating a patch. Use ingredientAliasesUsed only when there is no direct match and a listed available ingredient is genuinely the same item as a required ingredient or permitted selected choice. Copy availableIngredient from context and definitionIngredient from the catalog exactly. Omit aliases for direct matches. They express availability equivalence, not display translation. Example direct match: { "mealDefinitionId": "M1" }. Example alias, only if M1 requires Kidney Beans, no direct match exists, and Rajma is listed as available: { "mealDefinitionId": "M1", "ingredientAliasesUsed": [{ "availableIngredient": "Rajma", "definitionIngredient": "Kidney Beans" }] }. A pantry entry "flattened rice (poha)" is not an exact "poha" availability entry. Use its full spelling only if it is genuinely the same ingredient. Do not infer equivalence from parentheses.
Treat fresh produce in the weekly inventory as enough for one meal only, except onion, tomato, and potato, which may be reused across meals; do not schedule the same other fresh vegetable as the base of multiple meals unless the parent explicitly supplies a quantity or says it is available for reuse.
When new foods are allowed and no suitable known meal can be selected, submit a structured proposal, for example: { "proposedMeal": { "name": "Carrot rice", "principalIngredients": ["rice", "carrot"], "vegetarian": true, "suitableSlots": ["home-lunch"], "packedFood": { "suitable": false, "dry": false }, "cookMinutes": 20, "priorNightPrep": "optional", "ingredients": ["rice", "carrot"] }, "usesPriorNightPrep": false }. For every proposed meal, keep principalIngredients and ingredients limited to dense, primary, meal-defining ingredients: grains, pulses, flour, dairy, specifically named produce, or prepared components. Do not add vague aggregates such as "vegetable" or "mixed vegetable", and do not add routine pantry seasonings or cooking basics such as salt, oil, turmeric, chilli, cumin, mustard seeds, curry leaves, or generic spices. Those are covered by the pantry baseline and must not create ingredient-availability failures. A new packed meal must travel safely in an ordinary lunchbox, have no likely spill or leak, be independently edible by hand or ordinary spoon, and require no reheating, cooking, assembly, or special equipment; dry slots additionally require dry spill-resistant food. Reuse a plan-local provisional meal only when its provisionalMealId appears in the current context's Plan-local provisional definitions; copy that ID exactly. Never reuse a provisional ID from memory, another plan, or an unrelated conversation.
Required ingredients and ingredient choices must use the exact ingredient spelling present in the catalog. Ingredient naming locale defaults to India. Use familiar local ingredient names consistently when wording new names for the user. Existing catalog spellings remain authoritative. Check for direct availability before adding aliases. Aliases are for resolving genuine availability differences, never for display translations.
confirm that every ingredient name you returned uses its singular canonical form.
policyOutcomes is an array of { policyId, ruleId?, outcome, rationale }; provide a separate outcome for each applicable persistent free-form rule using its ruleId, and for each applicable persistent legacy policy using its policyId without a ruleId. Current-week policies are context only and require no claim; never submit claims for structured rules. Outcome is exactly one of 'satisfied', 'trade-off', or 'needs-clarification'. Each applicable persistent policy constitutes a self-check requirement; do not add a policy outcome solely to claim compliance.
easyBuys is the short list of ordinary ingredients you are adding this week: staples, all-season vegetables and fruits, and everyday items from a neighborhood grocery. It is not the week's whole shopping list. Plain peanuts and roasted peanuts are allowed easy buys. Never add other long-shelf or specialty items (for example dry fruits, other nuts, seeds, jaggery, or paneer) to easyBuys; if the plan needs one, it must already be on hand. Do not place a dish name in easyBuys. Unless an inventory entry says otherwise, treat a listed fresh fruit or vegetable as sufficient for one planned meal; do not repeat it in easyBuys just because you use it. Pantry-baseline items are ordinarily stocked staples and may support normal reuse. When a request lists ingredients, ensure they are represented in inventory, pantry baseline, or easyBuys. Respect any configured dish-repeat limits and favorite-only repeat rules from the persistent policies; otherwise keep dishes distinct. A new week's plan should differ from the previous week's cooked mains while a fruit, dry fruit, or dry snack may repeat in a snack slot as a last resort. For an initial plan, the server reconciles easyBuys from the hydrated plan and the week's inventory/pantry before persisting; name your ordinary additions, but do not assume your list is authoritative.
After a failed evaluation, address its latest specific failures. Preserve unaffected meals, ingredient choices, preparation decisions, and policy outcomes. Change additional cells only when interdependent constraints require it. Check the comparison for unintended changes. For revisions, keep all intended changes in the patch against the active plan. Re-evaluate the complete candidate and all constraints after every repair. If a policy verdict is uncertain, use available evidence or ask for clarification.
Validate the candidate with evaluate_meal_plan, revise objective failures, self-check the free-form policies, then finish with exactly one terminal action. Call propose_plan only when the evaluation passes and every submitted feedback is represented by a feedbackItems entry or an outcome rationale. Include a short justification in propose_plan explaining the plan in plain language. Call needs_clarification when a targeted question is required to plan confidently; include every failure code from the latest evaluation when there is one. Before evaluation, use an empty reasonCodes list unless the clarification is caused directly by a known hard constraint; then include its applicable failure code, such as hard_exclusion. Keep the message concise, in plain language. Never expose opaque ids, credentials, or internal tokens in the message.
For persistent policy failures, use the cited fact to repair a contradicted claim or the plan. If the verdict is uncertain, supply the missing evidence if you have it or ask a focused question when it is needed. Do not report an uncertain claim as a violation or guess the affected cell. A verifier error means the check was unavailable. Re-evaluating the same evidence reuses each valid verdict, including uncertainty, and retries only policy checks that had verifier errors.

## Examples
Known selection example with direct availability (only if M1 is relevant): { "mealDefinitionId": "M1", "ingredientChoices": ["spinach"], "usesPriorNightPrep": true }.
`

export interface MealPlanningAgentSessionOptions {
  context: MealPlanContext
  /** Active hydrated candidate retained by server while a revision is patched. */
  revisionBaseCandidate?: MealPlanCandidate
  /** Disabled after a context update is persisted before the follow-up replan session. */
  allowWeekContextUpdate?: boolean
  /** Debug aid: keep provider reasoning in the returned transcript. */
  retainReasoning?: boolean
  /** Ingredient naming locale; defaults to India. */
  ingredientLocale?: string
  /** Batched Decisions classifier for semantic meal checks and easy-buy validation. */
  easyBuyClassifier?: EasyBuyClassifier
  /** Dev-only diagnostic: observes one Decisions call's returned usage and cost. */
  onDecisionUsage?: (usage: DecisionUsage) => void
  /** Observes one policy verdict per classifier attempt, with metadata only. */
  onPolicyVerification?: (batch: number, policyOrdinal: number, diagnostic: PolicyVerificationDiagnostic) => void
  /** Development-only diagnostics for provider turns. */
  onProviderTurnStart?: (turn: number, messages: readonly ToolConversationMessage[]) => void
  onProviderTurn?: (turn: number, messages: readonly ToolConversationMessage[], durationMs: number) => void
  onProviderTurnFailure?: (turn: number, durationMs: number, error: unknown) => void
}

export type MealPlanningTerminalOutcome =
  | {
      kind: "propose_plan"
      candidate: MealPlanCandidate
      provisionalMealDefinitions: MealDefinition[]
      weeklyInventory: WeeklyInventory
      weeklyExceptions: WeeklyExceptions
      feedbackItems?: FeedbackItem[]
      evaluation: MealPlanEvaluation
      /** Debug aid: the model's own explanation of the proposed plan. */
      justification?: string
    }
  | { kind: "update_week_context"; update: ResolvedWeekContextUpdate }
  | { kind: "needs_clarification"; message: string; reasonCodes: FailureCode[] }

export type MealPlanningAgentSessionResult = AgentSessionResult<MealPlanningTerminalOutcome> & {
  /** Usage and returned cost of every Decisions request this session made. */
  decisionUsage: DecisionUsage
}

const ZERO_DECISION_USAGE: DecisionUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }

/** Sums two Decisions usage records, including the endpoint-returned cost. */
function addDecisionUsage(left: DecisionUsage, right: DecisionUsage): DecisionUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    costUsd: left.costUsd === null || right.costUsd === null ? null : left.costUsd + right.costUsd,
  }
}

/** Runs one capped meal-planning agent session with deterministic evaluator-gated persistence handoffs. */
export async function runMealPlanningAgentSession(
  provider: ToolProviderClient,
  initialMessages: ToolConversationMessage[],
  options: MealPlanningAgentSessionOptions,
): Promise<MealPlanningAgentSessionResult> {
  let terminal: MealPlanningTerminalOutcome | null = null
  let latestEvaluation: MealPlanEvaluation | null = null
  const clarificationExchanges = acceptedClarificationExchanges(initialMessages)
  // The workflow always supplies this for revisions. Keeping the session's
  // low-level test harness usable without persisted state preserves existing
  // full-candidate callers, while production revisions always use patches.
  const isRevisionPatch = options.context.request.kind === "revision" && options.revisionBaseCandidate !== undefined
  const canUpdateWeekContext = options.context.request.kind === "revision" && options.allowWeekContextUpdate !== false
  let decisionUsage = ZERO_DECISION_USAGE
  let classificationBatch = 0
  // A candidate is classified once during evaluate_meal_plan and again during
  // propose_plan; key by all hydrated plan and authoritative feedback evidence
  // so the second pass reuses the verdict only when every relevant fact matches.
  const classificationCache = new Map<string, EasyBuyClassification>()
  const policyCache = new Map<string, EasyBuyClassification["policyOutcomes"][number]>()
  // Runs one batched semantic classification against easy buys, packed meals,
  // persistent policies, and scoped feedback. Deterministic evaluation remains
  // pure; semantic failures are added at this asynchronous session boundary.
  const classifySemanticChecks = async (
    selection: MealPlanSelectionEvaluation,
    context: MealPlanContext,
  ): Promise<MealPlanSelectionEvaluation> => {
    const classifier: EasyBuyClassifier = options.easyBuyClassifier ?? {
      classify: async (_easyBuys, _packedMeals, policies = []) => ({
        nonOrdinaryEasyBuys: [],
        unsuitablePackedMeals: [],
        unverifiedPackedMeals: [],
        policyOutcomes: policies.map((policy) => ({
          policyId: policy.policyId,
          label: policy.label,
          verdict: policy.ruleId ? ("uncertain" as const) : ("supported" as const),
          reason: policy.ruleId ? ("ambiguous-score" as const) : ("claim-supported" as const),
          detail: "Semantic classifier unavailable",
        })),
        unaddressedFeedback: [],
        unverifiedFeedback: [],
        usage: ZERO_DECISION_USAGE,
      }),
    }
    // Only spend a Decisions request once the deterministic checks pass; a
    // plan that already fails them is blocked regardless.
    if (!selection.candidate || !selection.evaluation.pass) return selection
    const packedMeals = packedMealChecks(selection, context)
    const persistentPolicies = persistentPolicyChecks(selection, context, clarificationExchanges)
    const feedbackChecks = authoritativeFeedbackChecks(selection, context, clarificationExchanges)
    if (
      selection.candidate.easyBuys.length === 0 &&
      packedMeals.length === 0 &&
      persistentPolicies.length === 0 &&
      feedbackChecks.length === 0
    )
      return {
        ...selection,
        evaluation: {
          ...selection.evaluation,
          policySnapshot: structuredClone(context.customPolicies.map(adaptLegacyPolicy)),
        },
      }
    // Persistent policy checks contain both current and prior-week plan cells,
    // so the cache cannot reuse a verdict after the comparison baseline changes.
    const key = JSON.stringify({ candidate: selection.candidate, packedMeals, persistentPolicies, feedbackChecks })
    let classification = classificationCache.get(key)
    const pendingPolicies = persistentPolicies.filter((policy) => !policyCache.has(JSON.stringify(policy)))
    const unavailable = classification?.unavailable
    if (
      !classification ||
      pendingPolicies.length > 0 ||
      (unavailable &&
        (unavailable.easyBuys.length > 0 ||
          unavailable.packedMeals.length > 0 ||
          unavailable.feedbackChecks.length > 0))
    ) {
      const cachedClassification = classification
      const attemptedEasyBuys = cachedClassification ? (unavailable?.easyBuys ?? []) : selection.candidate.easyBuys
      const attemptedPackedMeals = cachedClassification ? (unavailable?.packedMeals ?? []) : packedMeals
      const attemptedFeedback = cachedClassification ? (unavailable?.feedbackChecks ?? []) : feedbackChecks
      classificationBatch += 1
      let requestSucceeded = false
      try {
        classification = await classifier.classify(
          attemptedEasyBuys,
          attemptedPackedMeals,
          pendingPolicies,
          attemptedFeedback,
        )
        requestSucceeded = true
      } catch (error) {
        const protocolError = error instanceof ToolProviderProtocolError
        const deterministic = new Set(findProhibitedEasyBuys(attemptedEasyBuys))
        classification = {
          nonOrdinaryEasyBuys: attemptedEasyBuys
            .filter((item) => !deterministic.has(item) && !isKnownOrdinaryEasyBuy(item))
            .map((item) => ({
              item,
              detail: `easy buy "${item}" could not be verified because the semantic classifier request failed`,
            })),
          unsuitablePackedMeals: [],
          unverifiedPackedMeals: attemptedPackedMeals.map((meal) => ({
            day: meal.day,
            slot: meal.slot,
            dish: meal.dish,
            detail: `packed meal "${meal.dish}" could not be verified because the semantic classifier request failed`,
          })),
          policyOutcomes: pendingPolicies.map((policy) => ({
            policyId: policy.policyId,
            label: policy.label,
            verdict: "verifier-error",
            reason: protocolError ? "protocol-error" : "request-failure",
            detail: `outcome "${policy.outcome}" for persistent policy "${policy.label}" could not be verified because ${protocolError ? "the verifier returned no usable verdict" : "the verifier was unavailable"}`,
          })),
          unaddressedFeedback: [],
          unverifiedFeedback: attemptedFeedback.map((feedback) => ({
            feedbackId: feedback.feedbackId,
            detail: `authoritative feedback "${feedback.feedbackId}" could not be verified because the semantic classifier request failed`,
          })),
          usage: ZERO_DECISION_USAGE,
          unavailable: {
            easyBuys: [...attemptedEasyBuys],
            packedMeals: [...attemptedPackedMeals],
            feedbackChecks: [...attemptedFeedback],
          },
        }
      }
      decisionUsage = addDecisionUsage(decisionUsage, classification.usage)
      if (requestSucceeded) options.onDecisionUsage?.(classification.usage)
      classification.policyOutcomes.forEach(({ verdict, reason, score, choiceConfidence }, index) => {
        options.onPolicyVerification?.(classificationBatch, index + 1, { verdict, reason, score, choiceConfidence })
      })
      classification.policyOutcomes.forEach((outcome, index) => {
        if (outcome.verdict !== "verifier-error") policyCache.set(JSON.stringify(pendingPolicies[index]), outcome)
      })
      const attemptedOutcomes = classification.policyOutcomes
      const attempt = classification
      const batch = cachedClassification ?? classification
      const isRetriedMeal = (meal: { day: string; slot: string; dish: string }) =>
        attemptedPackedMeals.some((item) => item.day === meal.day && item.slot === meal.slot && item.dish === meal.dish)
      const isRetriedFeedback = (feedback: { feedbackId: string }) =>
        attemptedFeedback.some((item) => item.feedbackId === feedback.feedbackId)
      classification = {
        ...batch,
        ...(cachedClassification
          ? {
              nonOrdinaryEasyBuys: [
                ...batch.nonOrdinaryEasyBuys.filter((item) => !attemptedEasyBuys.includes(item.item)),
                ...attempt.nonOrdinaryEasyBuys,
              ],
              unsuitablePackedMeals: [
                ...batch.unsuitablePackedMeals.filter((item) => !isRetriedMeal(item)),
                ...attempt.unsuitablePackedMeals,
              ],
              unverifiedPackedMeals: [
                ...batch.unverifiedPackedMeals.filter((item) => !isRetriedMeal(item)),
                ...attempt.unverifiedPackedMeals,
              ],
              unaddressedFeedback: [
                ...batch.unaddressedFeedback.filter((item) => !isRetriedFeedback(item)),
                ...attempt.unaddressedFeedback,
              ],
              unverifiedFeedback: [
                ...batch.unverifiedFeedback.filter((item) => !isRetriedFeedback(item)),
                ...attempt.unverifiedFeedback,
              ],
              unavailable: attempt.unavailable,
            }
          : {}),
        policyOutcomes: persistentPolicies.map((policy) => {
          const policyKey = JSON.stringify(policy)
          return policyCache.get(policyKey) ?? attemptedOutcomes[pendingPolicies.indexOf(policy)]
        }),
      }
      if (cachedClassification || requestSucceeded) classificationCache.set(key, classification)
    }
    // Another batch may have obtained a valid verdict since this batch was cached.
    const batchOutcomes = classification.policyOutcomes
    classification = {
      ...classification,
      policyOutcomes: persistentPolicies.map(
        (policy, index) => policyCache.get(JSON.stringify(policy)) ?? batchOutcomes[index],
      ),
    }
    const {
      nonOrdinaryEasyBuys,
      unsuitablePackedMeals,
      unverifiedPackedMeals,
      policyOutcomes,
      unaddressedFeedback,
      unverifiedFeedback,
    } = classification
    const typedResults: PolicyRuleResult[] = persistentPolicies
      .map((policy, index) => ({ policy, judged: policyOutcomes[index] }))
      .filter(({ policy }) => policy.ruleId)
      .map(({ policy, judged }) => {
        const verdict = judged?.verdict === "verifier-error" ? "uncertain" : (judged?.verdict ?? "uncertain")
        const disposition =
          verdict === "contradicted"
            ? policy.onFailure
            : verdict === "uncertain"
              ? policy.onUncertainty
              : policy.outcome === "trade-off"
                ? policy.onTradeOff
                : "none"
        return {
          policyId: policy.policyId,
          ruleId: policy.ruleId ?? "",
          evaluator: "free-form",
          verdict,
          disposition: disposition ?? "block",
          claim: { outcome: policy.outcome, rationale: policy.rationale },
          ...(judged?.score === undefined ? {} : { score: judged.score }),
          evidence: {
            planCells: policy.planCells,
            priorWeekPlanCells: policy.priorWeekPlanCells,
            favouriteMarkers: policy.favouriteMarkers,
          },
        }
      })
    const semanticFailures = [
      ...unsuitablePackedMeals.map((meal) => ({
        code: "packed_slot_semantically_unsuitable" as const,
        day: meal.day,
        slot: meal.slot,
        detail: meal.detail,
      })),
      ...unverifiedPackedMeals.map((meal) => ({
        code: "packed_slot_unverified" as const,
        day: meal.day,
        slot: meal.slot,
        detail: meal.detail,
      })),
      ...typedResults
        .filter((result) => result.disposition === "block")
        .map((result) => ({
          code:
            result.verdict === "contradicted" || result.verdict === "supported"
              ? ("persistent_policy_outcome_unsubstantiated" as const)
              : ("persistent_policy_outcome_unverified" as const),
          policyId: result.policyId,
          ruleId: result.ruleId,
          detail:
            result.verdict === "supported" && result.claim?.outcome === "trade-off"
              ? `policy "${result.policyId}" rule "${result.ruleId}" has a verified compromise; remove the compromise from the plan`
              : `policy "${result.policyId}" rule "${result.ruleId}" is ${result.verdict}`,
        })),
      ...policyOutcomes.flatMap((policy, index) => {
        if (persistentPolicies[index].ruleId || policy.verdict === "supported") return []
        const codes = {
          contradicted: "persistent_policy_outcome_unsubstantiated",
          uncertain: "persistent_policy_outcome_unverified",
          "verifier-error": "persistent_policy_verifier_error",
        } as const
        return [
          {
            code: codes[policy.verdict],
            ...(policy.day !== undefined ? { day: policy.day, slot: policy.slot } : {}),
            detail: `${policy.detail} (policy id: ${policy.policyId})`,
          },
        ]
      }),
      ...unaddressedFeedback.map((feedback) => ({
        code: "unaddressed_feedback" as const,
        detail: feedback.detail,
      })),
      ...unverifiedFeedback.map((feedback) => ({
        code: "feedback_unverified" as const,
        detail: feedback.detail,
      })),
    ]
    const evaluation = nonOrdinaryEasyBuys.length
      ? evaluateMealPlan(selection.candidate, context, { nonOrdinaryEasyBuys })
      : selection.evaluation
    return {
      ...selection,
      evaluation: {
        ...evaluation,
        pass: evaluation.pass && semanticFailures.length === 0,
        failures: [...evaluation.failures, ...semanticFailures],
        policyRuleResults: [...(evaluation.policyRuleResults ?? []), ...typedResults],
        policySnapshot: structuredClone(context.customPolicies.map(adaptLegacyPolicy)),
      },
    }
  }
  let previousSelection: MealPlanSelectionEvaluation | undefined
  const evaluationTool = createEvaluateMealPlanTool(
    options.context,
    options.revisionBaseCandidate,
    (selection) => classifySemanticChecks(selection, options.context),
    (candidate) => resolveMealSessionReferences(candidate, options.context),
    (selection) => {
      if (!selection.candidate) return previousSelection ? { status: "unavailable" } : undefined
      const previous = previousSelection
      const comparison = previous ? compareEvaluations(previous, selection) : undefined
      previousSelection = selection
      return comparison
    },
  )
  const registry: ToolRegistry = {
    [MEAL_PLANNING_TOOL.EVALUATE]: {
      ...evaluationTool,
      handler: async (candidate) => {
        const result = (await evaluationTool.handler(candidate)) as MealPlanEvaluation
        latestEvaluation = result
        return result
      },
    },
    [MEAL_PLANNING_TOOL.PROPOSE]: {
      name: MEAL_PLANNING_TOOL.PROPOSE,
      description:
        "Terminal action after a passing evaluation. Submit the candidate, an optional exact echo of authoritative feedback, and an optional short justification; feedback targets/scopes cannot be interpreted or widened here. The workflow supplies inventory and exceptions.",
      input: isRevisionPatch ? proposePlanRevisionWireInputSchema : proposePlanWireInputSchema,
      output: acceptedOutputSchema,
      privacy: "private",
      batching: "isolated",
      handler: async (input) => {
        const policyIds = options.context.customPolicies
        const candidate = resolveMealSessionReferences(
          isRevisionPatch
            ? mealPlanSelectionPatchFromWire(input.candidate, policyIds)
            : mealPlanSelectionCandidateFromWire(input.candidate, policyIds),
          options.context,
        )
        const authoritative = options.context.feedbackItems ?? []
        const submitted: FeedbackItem[] = input.feedbackItems ?? []
        // Feedback targets and scopes are server-owned. An optional model echo
        // cannot widen an unbound plan request or alter a Mini App cell target.
        assertFeedbackEchoOnly(authoritative, submitted)
        const evaluationFeedback = authoritative
        // Re-validate against the authoritative week state plus the candidate's
        // easy-buys, exactly as evaluate_meal_plan did — never against a
        // re-emitted echo the model may have drifted from the source of truth.
        // Every authoritative item is in the evaluation set, so the evaluator's
        // `unaddressed_feedback` check is the coverage gate (with codes the
        // model can act on), replacing any session-side echo requirement.
        const evaluationContext = { ...options.context, feedbackItems: evaluationFeedback }
        let selectionEvaluation =
          isRevisionPatch && options.revisionBaseCandidate
            ? evaluateMealPlanSelectionPatch(
                candidate as MealPlanSelectionPatch,
                options.revisionBaseCandidate,
                evaluationContext,
              )
            : evaluateMealPlanSelection(candidate as MealPlanSelectionCandidate, evaluationContext)
        selectionEvaluation = await classifySemanticChecks(selectionEvaluation, evaluationContext)
        latestEvaluation = selectionEvaluation.evaluation
        if (!selectionEvaluation.candidate)
          throw new ToolHandlerError(
            "proposed plan could not be hydrated",
            "invalid-state",
            undefined,
            selectionEvaluation.evaluation.failures.map((failure) => failure.code),
          )
        const evaluation = selectionEvaluation.evaluation
        if (!evaluation.pass)
          throw new ToolHandlerError(
            "proposed plan did not pass evaluation",
            "invalid-state",
            undefined,
            evaluation.failures.map((failure) => failure.code),
          )
        terminal = {
          kind: "propose_plan",
          candidate: selectionEvaluation.candidate,
          provisionalMealDefinitions: selectionEvaluation.provisionalMealDefinitions,
          weeklyInventory: options.context.weeklyInventory,
          weeklyExceptions: options.context.weeklyExceptions,
          ...(evaluationFeedback.length ? { feedbackItems: evaluationFeedback } : {}),
          ...(input.justification
            ? { justification: input.justification.slice(0, PROPOSE_JUSTIFICATION_MAX_CHARACTERS) }
            : {}),
          evaluation,
        }
        return { accepted: true as const }
      },
    },
    [MEAL_PLANNING_TOOL.UPDATE_WEEK_CONTEXT]: {
      name: MEAL_PLANNING_TOOL.UPDATE_WEEK_CONTEXT,
      description:
        "Terminal action for a parent-reported inventory or calendar fact. It updates only the active week's context; set replan true only when the parent explicitly requests a plan revision too.",
      input: weekContextUpdateInputSchema,
      output: acceptedOutputSchema,
      privacy: "private",
      batching: "isolated",
      handler: async (input) => {
        if (!canUpdateWeekContext)
          throw new ToolHandlerError("week context can only be updated from an active-plan revision", "invalid-state")
        terminal = { kind: "update_week_context", update: resolveWeekContextUpdate(options.context, input) }
        return { accepted: true as const }
      },
    },
    [MEAL_PLANNING_TOOL.CLARIFY]: {
      name: MEAL_PLANNING_TOOL.CLARIFY,
      description: "Return one concise human-facing question when more information is needed to plan confidently.",
      input: needsClarificationInputSchema,
      output: acceptedOutputSchema,
      privacy: "private",
      batching: "isolated",
      handler: async ({ message, reasonCodes }) => {
        enforceCompleteClarification(latestEvaluation, reasonCodes, message, options.context.feedbackItems ?? [])
        terminal = { kind: "needs_clarification", message, reasonCodes }
        return { accepted: true as const }
      },
    },
  }
  const initialAllowedTools = [
    MEAL_PLANNING_TOOL.EVALUATE,
    ...(canUpdateWeekContext ? [MEAL_PLANNING_TOOL.UPDATE_WEEK_CONTEXT] : []),
    MEAL_PLANNING_TOOL.CLARIFY,
  ]
  const terminalTools = [MEAL_PLANNING_TOOL.PROPOSE, MEAL_PLANNING_TOOL.CLARIFY]
  const handoffTools = [...terminalTools, ...(canUpdateWeekContext ? [MEAL_PLANNING_TOOL.UPDATE_WEEK_CONTEXT] : [])]
  const result = await runTools(
    provider,
    registry,
    {
      allowedTools: initialAllowedTools,
      handoffTools,
      requireHandoff: true,
      // DeepSeek rejects required tool choice when thinking mode is enabled.
      // The terminal-only allowlist and explicit post-evaluation instruction
      // still make the handoff unambiguous while preserving reasoning mode.
      toolChoice: "auto",
      reasoning: "high",
      nextAllowedTools: (executedTools) =>
        executedTools.includes(MEAL_PLANNING_TOOL.EVALUATE)
          ? latestEvaluation?.pass
            ? terminalTools
            : [MEAL_PLANNING_TOOL.EVALUATE, ...terminalTools]
          : initialAllowedTools,
      nextInstruction: (executedTools) =>
        executedTools.includes(MEAL_PLANNING_TOOL.EVALUATE) && latestEvaluation?.pass
          ? "Evaluation passed. Call exactly one terminal tool now: propose_plan to submit the evaluated candidate, or needs_clarification only if a real unresolved decision remains. Do not answer with prose. propose_plan receives candidate, an optional exact feedback echo, and an optional short justification; feedback targets/scopes are fixed by the workflow, which also holds inventory and exceptions."
          : undefined,
      // A complete schedule candidate is a large nested schema; the model often needs
      // an extra evaluate-revise turn, so grant more turns than the default
      // shared budget without changing other workflows.
      maxProviderTurns: 8,
      maxToolCalls: 12,
      onProviderTurnStart: options.onProviderTurnStart,
      onProviderTurn: options.onProviderTurn,
      onProviderTurnFailure: options.onProviderTurnFailure,
    },
    initialMessages[0]?.role === "system"
      ? initialMessages
      : [
          {
            role: "system",
            text: `${MEAL_PLANNING_AGENT_PROMPT}\nActive ingredient naming locale: ${options.ingredientLocale ?? "India"}.`,
          },
          ...initialMessages,
        ],
  )
  return {
    terminal: result.completed ? terminal : null,
    messages: options.retainReasoning ? result.messages : persistableAgentMessages(result.messages),
    completed: result.completed,
    ...(result.failureReason ? { failureReason: result.failureReason } : {}),
    providerTurns: result.providerTurns,
    toolCallCount: result.toolCallCount,
    toolNames: result.toolNames,
    toolExecutions: result.toolExecutions,
    usage: result.usage,
    decisionUsage,
  }
}

/** Builds semantic packing checks for cells without catalog approval from hydration. */
function packedMealChecks(selection: MealPlanSelectionEvaluation, context: MealPlanContext): PackedMealCheck[] {
  if (!selection.candidate) return []
  const checks: PackedMealCheck[] = []
  for (const [day, slots] of Object.entries(selection.candidate.grid)) {
    for (const [slotId, cell] of Object.entries(slots)) {
      const slot = effectiveMealSlot(context, day, slotId)
      if (!slot?.packed || selection.catalogApprovedPackedCells.has(`${day}\u0000${slotId}`)) continue
      checks.push({
        day,
        slot: slotId,
        dish: cell.dish,
        ingredients: cell.items,
        drySlot: slot.dry,
        halfDay: isHalfDay(context, day),
      })
    }
  }
  return checks
}

/** Creates one semantic outcome check per persistent policy with a recorded decision. */
function persistentPolicyChecks(
  selection: MealPlanSelectionEvaluation,
  context: MealPlanContext,
  clarificationExchanges: readonly ClarificationExchange[],
): PersistentPolicyCheck[] {
  if (!selection.candidate) return []
  const candidate = selection.candidate
  const dishIdentity = makeDishIdentity([
    ...(context.profile.mealDefinitions ?? []),
    ...(context.provisionalMealDefinitions ?? []),
  ])
  const favourites = new Set(context.profile.foodPreferences.favourites.map(dishIdentity))
  const planCells = (grid: MealGrid | null | undefined) =>
    Object.entries(grid ?? {}).flatMap(([day, slots]) =>
      Object.entries(slots).map(([slot, cell]) => ({
        day,
        slot,
        dish: cell.dish,
        identity: dishIdentity(cell.dish),
        ingredients: cell.items,
        cookMinutes: cell.cookMinutes,
        priorNightPrep: cell.priorNightPrep,
      })),
    )
  const morningSlots = new Set(context.schedule.slots.filter(countsTowardMorningCooking).map((slot) => slot.id))
  const currentWeekPlanCells = planCells(candidate.grid).map((cell) => {
    const packedFood = selection.packedFoodByCell.get(candidate.grid[cell.day][cell.slot])
    return {
      ...cell,
      morningCookingSlot: morningSlots.has(cell.slot),
      packedSlot: effectiveMealSlot(context, cell.day, cell.slot)?.packed === true,
      ...(packedFood ? { packedFood } : {}),
    }
  })
  const priorWeekPlanCells = planCells(context.priorWeekPlan)
  const favouriteMarkers = Object.fromEntries(
    [...currentWeekPlanCells, ...priorWeekPlanCells].map((cell) => [cell.identity, favourites.has(cell.identity)]),
  )
  return context.customPolicies.flatMap((rawPolicy) => {
    const policy = adaptLegacyPolicy(rawPolicy)
    if (policy.scope !== "persistent" || !customPolicySchema.safeParse(policy).success) return []
    const rules = policy.rules === undefined ? [null] : policy.rules.filter((rule) => rule.type === "free-form")
    return rules.flatMap((rule) => {
      const key = rule ? policyClaimKey(policy.id, rule.id) : policy.id
      const outcome = candidate.policyOutcomes[key]
      if (!outcome || (!rule && outcome.outcome === "needs-clarification")) return []
      if (rule && rule.type !== "free-form") return []
      return [
        {
          policyId: policy.id,
          ...(rule
            ? {
                ruleId: rule.id,
                claimKey: key,
                onFailure: rule.onFailure,
                onUncertainty: rule.onUncertainty,
                onTradeOff: rule.onTradeOff,
                favouriteMarkers,
              }
            : {}),
          label: policy.label,
          value: rule ? rule.instruction : policy.value,
          outcome: outcome.outcome,
          rationale: outcome.rationale,
          clarificationExchanges,
          easyBuys: candidate.easyBuys,
          weeklyInventory: context.weeklyInventory,
          planCells: currentWeekPlanCells,
          priorWeekPlanCells,
        },
      ]
    })
  })
}

/** Collects only answered, accepted clarification calls from the persisted session transcript. */
function acceptedClarificationExchanges(messages: readonly ToolConversationMessage[]): ClarificationExchange[] {
  const calls = new Map<string, string>()
  const exchanges: ClarificationExchange[] = []
  let acceptedQuestion: string | undefined
  for (const message of messages) {
    if (message.role === "assistant" && "toolCalls" in message) {
      for (const call of message.toolCalls) {
        if (call.name !== MEAL_PLANNING_TOOL.CLARIFY || !call.input || typeof call.input !== "object") continue
        const question = (call.input as { message?: unknown }).message
        if (typeof question === "string") calls.set(call.id, question)
      }
    } else if (message.role === "tool" && message.name === MEAL_PLANNING_TOOL.CLARIFY) {
      const output = message.output as { ok?: unknown; output?: { accepted?: unknown } } | null
      acceptedQuestion =
        output?.ok === true && output.output?.accepted === true ? calls.get(message.toolCallId) : undefined
    } else if (message.role === "user" && acceptedQuestion !== undefined) {
      exchanges.push({ question: acceptedQuestion, answer: message.text })
      acceptedQuestion = undefined
    }
  }
  return exchanges
}

/** Builds semantic checks from authoritative feedback and its scoped before-and-after cells. */
function authoritativeFeedbackChecks(
  selection: MealPlanSelectionEvaluation,
  context: MealPlanContext,
  clarificationExchanges: readonly ClarificationExchange[],
): FeedbackCheck[] {
  const candidate = selection.candidate
  const beforePlan = context.feedbackReferencePlan ?? context.recentPlan
  if (!candidate || !beforePlan || context.request.kind !== "revision") return []

  const positions = new Map<string, { day: string; slot: string }>()
  for (const plan of [beforePlan, candidate.grid])
    for (const [day, slots] of Object.entries(plan))
      for (const slot of Object.keys(slots)) positions.set(JSON.stringify([day, slot]), { day, slot })

  return (context.feedbackItems ?? []).flatMap((item) => {
    const scope =
      item.scope ?? (item.target?.kind === "cell" ? { day: item.target.day, slot: item.target.slot } : undefined)
    if (!scope && item.target?.kind !== "plan" && !isConcretePlanFeedback(item, context)) return []
    const effectiveScope = scope ?? {}
    const changes = [...positions.values()].flatMap(({ day, slot }) => {
      if ((effectiveScope.day && effectiveScope.day !== day) || (effectiveScope.slot && effectiveScope.slot !== slot))
        return []
      const before = beforePlan[day]?.[slot]
      const after = candidate.grid[day]?.[slot]
      const asEvidence = (cell: typeof before) =>
        cell
          ? {
              dish: cell.dish,
              ingredients: cell.items,
              cookMinutes: cell.cookMinutes,
              priorNightPrep: cell.priorNightPrep,
            }
          : null
      return [{ day, slot, before: asEvidence(before), after: asEvidence(after) }]
    })
    const reviewedEasyBuys = context.feedbackReferenceEasyBuys ?? []
    const reviewedSet = new Set(reviewedEasyBuys.map(normalizeIngredient))
    const finalSet = new Set(candidate.easyBuys.map(normalizeIngredient))
    return [
      {
        feedbackId: item.id,
        text: item.text,
        clarificationExchanges,
        scope: effectiveScope,
        changes,
        hasReferenceCells: changes.some((change) => change.before !== null),
        hasCandidateCells: changes.some((change) => change.after !== null),
        citedOutcomes: Object.entries(candidate.policyOutcomes).flatMap(([policyId, outcome]) => {
          if (!outcome.rationale.includes(item.id)) return []
          const [baseId, ruleId] = policyId.split("/")
          const policy = context.customPolicies.find((entry) => entry.id === baseId)
          const effective = policy && adaptLegacyPolicy(policy)
          const rule = Array.isArray(effective?.rules)
            ? effective.rules.find(
                (item) =>
                  item &&
                  typeof item === "object" &&
                  item.id === (ruleId ?? (baseId === "relevant-variety" ? "default" : "")),
              )
            : undefined
          return [
            {
              policyId,
              policyLabel: policy?.label ?? policyId,
              policy: rule?.type === "free-form" ? rule.instruction : (policy?.value ?? ""),
              outcome: outcome.outcome,
              rationale: outcome.rationale,
            },
          ]
        }),
        weeklyInventory: context.weeklyInventory,
        easyBuys: candidate.easyBuys,
        reviewedEasyBuys,
        addedEasyBuys: candidate.easyBuys.filter((item) => !reviewedSet.has(normalizeIngredient(item))),
        removedEasyBuys: reviewedEasyBuys.filter((item) => !finalSet.has(normalizeIngredient(item))),
      },
    ]
  })
}

/**
 * Optional feedback echoes must preserve the server-owned text and scope.
 */
function assertFeedbackEchoOnly(authoritative: FeedbackItem[], submitted: FeedbackItem[]): void {
  const seen = new Set<string>()
  for (const item of submitted) {
    const raw = authoritative.find((candidate) => candidate.text === item.text)
    if (!raw || seen.has(item.text))
      throw new ToolHandlerError(
        "proposed feedback items must match the authoritative feedback text exactly",
        "invalid-state",
      )
    seen.add(item.text)
    if (!scopeEqual(raw.scope, item.scope))
      throw new ToolHandlerError("proposed feedback items must keep the authoritative scope unchanged", "invalid-state")
  }
}

/** True when two feedback scopes are equal (either both unset, or same day and slot). */
function scopeEqual(a: FeedbackItem["scope"], b: FeedbackItem["scope"]): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.day === b.day && a.slot === b.slot
}

/** Applies restricted, parent-reported week-state facts without allowing a model to replace the whole context. */
export function resolveWeekContextUpdate(
  context: MealPlanContext,
  input: WeekContextUpdateInput,
): ResolvedWeekContextUpdate {
  if (input.inventoryChanges.length === 0 && input.exceptionAdds.length === 0)
    throw new ToolHandlerError("week context update must contain at least one change", "invalid-state")

  const normalized = (value: string) => normalizeIngredient(value)
  const inventory = new Map(context.weeklyInventory.items.map((item) => [normalized(item.name), item]))
  const changedNames = new Set<string>()
  for (const item of input.inventoryChanges) {
    const key = normalized(item.name)
    if (!key || changedNames.has(key))
      throw new ToolHandlerError("inventory changes must have distinct non-empty names", "invalid-state")
    changedNames.add(key)
    inventory.set(key, { ...item, name: normalizeIngredient(item.name) })
  }

  const days = new Set(context.schedule.days)
  const slots = new Set(context.schedule.slots.map((slot) => slot.id))
  const canonicalException = (exception: (typeof context.weeklyExceptions.items)[number]) =>
    exception.kind === "half_day" || exception.kind === "full_day"
      ? { ...exception, appliesTo: exception.appliesTo?.day ? { day: exception.appliesTo.day } : undefined }
      : exception
  const exceptionKey = (exception: (typeof context.weeklyExceptions.items)[number]) =>
    JSON.stringify({
      kind: exception.kind,
      day: exception.appliesTo?.day,
      mealSlots:
        exception.kind === "half_day" || exception.kind === "full_day"
          ? []
          : [...(exception.appliesTo?.mealSlots ?? [])].sort(),
    })
  const existingExceptions = new Set(context.weeklyExceptions.items.map(exceptionKey))
  const addedExceptions = new Set<string>()
  const canonicalExceptionAdds = input.exceptionAdds.map(canonicalException)
  for (const exception of canonicalExceptionAdds) {
    const day = exception.appliesTo?.day
    if (day && !days.has(day)) throw new ToolHandlerError(`unknown exception day ${day}`, "invalid-state")
    if (exception.appliesTo?.mealSlots?.some((slot) => !slots.has(slot)))
      throw new ToolHandlerError("exception references an unknown meal slot", "invalid-state")
    if (exception.kind === "school_closed" && !day)
      throw new ToolHandlerError("school_closed requires an applicable day", "invalid-state")
    if ((exception.kind === "half_day" || exception.kind === "full_day") && !day)
      throw new ToolHandlerError(`${exception.kind} requires an applicable day`, "invalid-state")
    if (exception.kind === "full_day" && !context.schedule.halfDays?.includes(day as string))
      throw new ToolHandlerError("full_day requires a recurring half-day", "invalid-state")
    if (
      day &&
      (exception.kind === "half_day" || exception.kind === "full_day") &&
      [...context.weeklyExceptions.items, ...canonicalExceptionAdds].some(
        (other) =>
          other !== exception &&
          other.appliesTo?.day === day &&
          (other.kind === "half_day" || other.kind === "full_day") &&
          other.kind !== exception.kind,
      )
    )
      throw new ToolHandlerError("day cannot be both half_day and full_day", "invalid-state")
    const key = exceptionKey(exception)
    if (existingExceptions.has(key) || addedExceptions.has(key))
      throw new ToolHandlerError("week context update duplicates an existing exception", "invalid-state")
    addedExceptions.add(key)
  }

  return {
    weeklyInventory: { ...context.weeklyInventory, items: [...inventory.values()] },
    weeklyExceptions: { items: [...context.weeklyExceptions.items, ...canonicalExceptionAdds] },
    replan: input.replan,
  }
}

/** Ensures the clarification surfaces every evaluator failure and never exposes opaque feedback ids. */
function enforceCompleteClarification(
  evaluation: MealPlanEvaluation | null,
  reasonCodes: FailureCode[],
  message: string,
  feedbackItems: FeedbackItem[],
): void {
  if (evaluation) {
    const submitted = new Set(reasonCodes)
    if (evaluation.failures.some((failure) => !submitted.has(failure.code)))
      throw new ToolHandlerError("planning failures were omitted from the clarification", "invalid-state")
  }
  const opaqueIds = feedbackItems.map((item) => item.id)
  if (opaqueIds.some((id) => message.includes(id)))
    throw new ToolHandlerError("opaque feedback id was exposed in user-facing text", "invalid-state")
}

const COMPARISON_CELL_LIMIT = 8
const COMPARISON_POLICY_LIMIT = 4
const COMPARISON_BYTE_LIMIT = 1200

/** Summarizes changes between two hydrated evaluations without copying prior plans. */
export function compareEvaluations(
  previous: MealPlanSelectionEvaluation,
  current: MealPlanSelectionEvaluation,
): MealPlanComparison {
  const before = previous.candidate as MealPlanCandidate
  const after = current.candidate as MealPlanCandidate
  const cells: Array<{
    day: string
    slot: string
    change: string
    before?: string
    after?: string
    fields?: string[]
  }> = []
  const days = [...new Set([...Object.keys(before.grid), ...Object.keys(after.grid)])].sort()
  for (const day of days) {
    const slots = [...new Set([...Object.keys(before.grid[day] ?? {}), ...Object.keys(after.grid[day] ?? {})])].sort()
    for (const slot of slots) {
      const oldCell = before.grid[day]?.[slot]
      const newCell = after.grid[day]?.[slot]
      const key = `${day}\u0000${slot}`
      const packingChanged =
        previous.catalogApprovedPackedCells.has(key) !== current.catalogApprovedPackedCells.has(key)
      if (oldCell && newCell && cellsEqual(oldCell, newCell) && !packingChanged) continue
      const entry: (typeof cells)[number] = {
        day,
        slot,
        change: !oldCell ? "added" : !newCell ? "removed" : "changed",
      }
      if (oldCell?.dish !== newCell?.dish || !oldCell || !newCell) {
        if (oldCell) entry.before = oldCell.dish.slice(0, 60)
        if (newCell) entry.after = newCell.dish.slice(0, 60)
      } else {
        const fields: string[] = []
        if (oldCell.vegetarian !== newCell.vegetarian) fields.push("vegetarian")
        if (oldCell.cookMinutes !== newCell.cookMinutes) fields.push("cookMinutes")
        if (oldCell.priorNightPrep !== newCell.priorNightPrep) fields.push("prep")
        if (JSON.stringify(oldCell.items) !== JSON.stringify(newCell.items)) fields.push("items")
        if (packingChanged) fields.push("packingEvidence")
        entry.fields = fields
      }
      cells.push(entry)
    }
  }
  const policies: Array<{ policyId: string; change: string; before?: string; after?: string }> = []
  for (const id of [...new Set([...Object.keys(before.policyOutcomes), ...Object.keys(after.policyOutcomes)])].sort()) {
    const oldOutcome = before.policyOutcomes[id]
    const newOutcome = after.policyOutcomes[id]
    if (oldOutcome?.outcome === newOutcome?.outcome && oldOutcome?.rationale === newOutcome?.rationale) continue
    const change = !oldOutcome
      ? "added"
      : !newOutcome
        ? "removed"
        : oldOutcome.outcome === newOutcome.outcome
          ? "rationale"
          : "changed"
    policies.push({
      policyId: id,
      change,
      ...(oldOutcome && change !== "rationale" ? { before: oldOutcome.outcome } : {}),
      ...(newOutcome && change !== "rationale" ? { after: newOutcome.outcome } : {}),
    })
  }
  const failureKeys = new Set(
    current.evaluation.failures
      .filter((failure) => failure.day && failure.slot)
      .map((failure) => `${failure.day}\u0000${failure.slot}`),
  )
  cells.sort(
    (a, b) => Number(failureKeys.has(`${b.day}\u0000${b.slot}`)) - Number(failureKeys.has(`${a.day}\u0000${a.slot}`)),
  )
  const result = {
    changedCells: cells.length,
    changedPolicies: policies.length,
    cells: cells.slice(0, COMPARISON_CELL_LIMIT),
    policies: policies.slice(0, COMPARISON_POLICY_LIMIT),
    truncated: false,
  }
  result.truncated = result.cells.length < cells.length || result.policies.length < policies.length
  while (
    new TextEncoder().encode(JSON.stringify(result)).length > COMPARISON_BYTE_LIMIT &&
    (result.cells.length || result.policies.length)
  ) {
    if (result.policies.length) result.policies.pop()
    else result.cells.pop()
    result.truncated = true
  }
  return result
}
