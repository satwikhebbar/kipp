import { computeCoverageSet } from "./coverage"
import { findProhibitedEasyBuys, reconcileEasyBuys } from "./easy-buys"
import { effectiveMealSlot } from "./half-day"
import { hydrateMealPlan, hydrateMealPlanPatch } from "./hydration"
import { normalizeIngredient } from "./ingredient-normalization"
import { adaptLegacyPolicy, customPolicySchema, policyClaimKey } from "./policy-rules"
import type {
  FeedbackItem,
  MealCell,
  MealDefinition,
  MealGrid,
  MealPlanCandidate,
  MealPlanContext,
  MealPlanEvaluation,
  MealPlanFailure,
  MealPlanMeasurements,
  MealPlanSelectionCandidate,
  MealPlanSelectionEvaluation,
  MealPlanSelectionPatch,
  MealSchedule,
  PolicyRuleResult,
} from "./types"

const MAX_PRIOR_NIGHT_PREP_PER_DAY = 2
const DEFAULT_URGENT_USE_BY_DAY = "Tue"

/** Normalize a dish name for case- and whitespace-insensitive comparisons. */
function normalizeDishName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ")
}

/** Resolve catalog primary names and aliases to one normalized dish identity. */
export function makeDishIdentity(definitions: MealDefinition[]): (name: string) => string {
  const canonicalByName = new Map<string, string>()
  for (const definition of definitions) {
    const canonical = normalizeDishName(definition.name)
    for (const name of [definition.name, ...(definition.aliases ?? [])]) {
      canonicalByName.set(normalizeDishName(name), canonical)
    }
  }
  return (name) => {
    const normalized = normalizeDishName(name)
    return canonicalByName.get(normalized) ?? normalized
  }
}

interface GridCellRef {
  day: string
  slotId: string
  cell: MealCell
}

/**
 * Evaluates the LLM-facing selection contract as one deterministic operation:
 * first validate and hydrate definitions, then reconcile the EasyBuys list from
 * the hydrated candidate and the week's inventory/pantry, then apply the
 * existing candidate evaluator. The hydrated, reconciled candidate is returned
 * only when it is valid enough to be evaluated or persisted.
 *
 * Ordinary ingredients the model did not list are shopping items, not hydration
 * failures (`allowMissingRequiredIngredients`); the reconciliation below is the
 * authoritative source of the persisted EasyBuys list. Explicitly unavailable
 * ingredients and structural failures still gate persistence.
 */
export function evaluateMealPlanSelection(
  selectionCandidate: MealPlanSelectionCandidate,
  context: MealPlanContext,
): MealPlanSelectionEvaluation {
  const hydration = hydrateMealPlan(selectionCandidate, context, undefined, true)
  if (!hydration.candidate) {
    return {
      ...hydration,
      evaluation: {
        pass: false,
        failures: hydration.failures,
        measurements: {
          morningCookByDay: {},
          morningCookMax: 0,
          priorNightPrepByDay: {},
          priorNightPrepMax: 0,
          dishRepeatCount: 0,
          dishRepeats: [],
          inventoryUsed: [],
          easyBuyCount: selectionCandidate.easyBuys.length,
        },
      },
    }
  }
  const candidate = reconcileEasyBuys(hydration.candidate, context)
  return { ...hydration, candidate, evaluation: evaluateMealPlan(candidate, context) }
}

/** Evaluates a revision patch after hydrating and merging it into the active plan. */
export function evaluateMealPlanSelectionPatch(
  patch: MealPlanSelectionPatch,
  base: MealPlanCandidate,
  context: MealPlanContext,
): MealPlanSelectionEvaluation {
  const hydration = hydrateMealPlanPatch(patch, base, context)
  if (!hydration.candidate) {
    return {
      ...hydration,
      evaluation: {
        pass: false,
        failures: hydration.failures,
        measurements: {
          morningCookByDay: {},
          morningCookMax: 0,
          priorNightPrepByDay: {},
          priorNightPrepMax: 0,
          dishRepeatCount: 0,
          dishRepeats: [],
          inventoryUsed: [],
          easyBuyCount: base.easyBuys.length,
        },
      },
    }
  }
  const inherited: MealPlanCandidate["policyOutcomes"] = {}
  for (const rawPolicy of context.customPolicies) {
    const policy = adaptLegacyPolicy(rawPolicy)
    if (policy.scope === "persistent") continue
    const keys =
      policy.rules === undefined
        ? [policy.id]
        : Array.isArray(policy.rules)
          ? policy.rules.flatMap((rule) => (rule?.type === "free-form" ? [policyClaimKey(policy.id, rule.id)] : []))
          : []
    for (const key of keys) if (base.policyOutcomes[key]) inherited[key] = base.policyOutcomes[key]
  }
  const previous = new Map(
    (context.recentPolicySnapshot ?? [])
      .filter((policy) => policy && typeof policy === "object" && typeof policy.id === "string")
      .map((policy) => [policy.id, adaptLegacyPolicy(policy)]),
  )
  for (const rawPolicy of context.customPolicies) {
    const policy = adaptLegacyPolicy(rawPolicy)
    const old = previous.get(policy.id)
    if (policy.scope !== "persistent" || !customPolicySchema.safeParse(policy).success) continue
    const compatibleBaseline = old && old.scope === "persistent" && customPolicySchema.safeParse(old).success
    if (policy.rules === undefined) {
      if (
        (!context.recentPolicySnapshot ||
          (compatibleBaseline && old.rules === undefined && old.value === policy.value)) &&
        base.policyOutcomes[policy.id]
      )
        inherited[policy.id] = base.policyOutcomes[policy.id]
    } else if (compatibleBaseline && Array.isArray(old.rules)) {
      for (const rule of policy.rules) {
        if (rule.type !== "free-form") continue
        const prior = old.rules.find((item) => item.id === rule.id && item.type === "free-form")
        const key = policyClaimKey(policy.id, rule.id)
        if (prior?.type === "free-form" && prior.instruction === rule.instruction && base.policyOutcomes[key])
          inherited[key] = base.policyOutcomes[key]
      }
    }
  }
  const candidate = reconcileEasyBuys(
    { ...hydration.candidate, policyOutcomes: patch.policyOutcomes ?? inherited },
    context,
  )
  return { ...hydration, candidate, evaluation: evaluateMealPlan(candidate, context) }
}

/** Enumerates every (day, slotId, cell) triple in a grid, in insertion order. */
function cellsIn(grid: MealGrid): GridCellRef[] {
  const refs: GridCellRef[] = []
  for (const [day, slots] of Object.entries(grid)) {
    for (const [slotId, cell] of Object.entries(slots)) refs.push({ day, slotId, cell })
  }
  return refs
}

/** True when two cells are structurally identical (dish, vegetarian flag, items, cook minutes, prep flag). */
function cellsEqual(a: MealCell, b: MealCell): boolean {
  return (
    a.dish === b.dish &&
    a.vegetarian === b.vegetarian &&
    a.cookMinutes === b.cookMinutes &&
    a.priorNightPrep === b.priorNightPrep &&
    a.items.length === b.items.length &&
    a.items.every((item, index) => item === b.items[index])
  )
}

/** True when a (day, slot) position falls within a feedback scope. */
function inFeedbackScope(scope: { day?: string; slot?: string }, day: string, slotId: string): boolean {
  return Boolean(scope.day || scope.slot) && (!scope.day || scope.day === day) && (!scope.slot || scope.slot === slotId)
}

type FeedbackContext = Pick<MealPlanContext, "recentPlan" | "feedbackReferencePlan"> &
  Partial<Pick<MealPlanContext, "schedule">>

const DAY_WORDS = "(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)"
const MEAL_WORDS = "(?:(?:school|home)\\s+lunch|breakfast|snack\\s*[12]?|lunch|dinner)"
const DAY_ABBREVIATION_LENGTH = 3

/** Builds a word-boundary pattern for configured slot names and IDs. */
function scheduleSlotPattern(schedule?: MealSchedule): string | undefined {
  const values = schedule?.slots.flatMap(({ id, name }) => [id.replace(/-/g, " "), name]) ?? []
  if (values.length === 0) return undefined
  const escaped = values
    .map((value) =>
      value
        .trim()
        .split(/[\s-]+/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("[\\s-]+"),
    )
    .sort((a, b) => b.length - a.length)
  return `(?:${escaped.join("|")})`
}

/** Checks whether feedback names any slot from the pinned schedule. */
function mentionsScheduleSlot(text: string, schedule?: MealSchedule): boolean {
  const pattern = scheduleSlotPattern(schedule)
  return pattern !== undefined && new RegExp(`(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`, "iu").test(text)
}

/** A plan target authorizes a revision only when the parent's text names a concrete change. */
export function isConcretePlanFeedback(item: FeedbackItem, context: FeedbackContext): boolean {
  if (item.scope || item.target?.kind === "cell") return false
  return planFeedbackClauses(item.text, context).some((text) => isPlanChangeClause(text, context))
}

/** Retains only instructions applicable to the newly eligible revision base. */
export function applicablePlanFeedback(items: FeedbackItem[], context: FeedbackContext): FeedbackItem[] {
  return items.flatMap((item) => {
    if (item.scope) return [item]
    const clauses = planFeedbackClauses(item.text, context).filter((text) => isPlanChangeClause(text, context))
    if (clauses.length === 0) return []
    const original = item.text.toLowerCase()
    const text = clauses
      .map((clause) => {
        const trimmed = clause.trim()
        const start = original.indexOf(trimmed)
        const end = start + trimmed.length
        return item.text.slice(start, end) + (/^[.!?;]/.test(item.text.slice(end)) ? item.text[end] : "")
      })
      .join(". ")
    return [{ ...item, text }]
  })
}

// Clause boundaries and intent classification must support the same instructions.
const PLAN_ACTION_WORDS =
  "replace|move|moving|swap|trade|switch|shift|use|serve|put|add|remove|include|omit|change|prefer|choose|make"
const PLAN_CONSTRAINT_WORDS = "(?:no|avoid|without)\\s+repeat(?:ed)?\\s+(?:dishes|meals)"
const PLAN_ACTION = new RegExp(`\\b(?:${PLAN_ACTION_WORDS})\\b`)
const PLAN_CONSTRAINT = new RegExp(`\\b${PLAN_CONSTRAINT_WORDS}\\b`)
const PLAN_TARGET = new RegExp(`\\b(?:${DAY_WORDS}|${MEAL_WORDS}|meal|dish)\\b`)
const PLAN_INSTRUCTION_START = `(?=(?:please\\s+)?(?:${PLAN_ACTION_WORDS}|${PLAN_CONSTRAINT_WORDS})\\b)`
const PLAN_CLAUSE_BOUNDARY = new RegExp(`[;.!?]+|\\b(?:and|but|so)\\s+${PLAN_INSTRUCTION_START}`)

/** Keeps a targetless "use X instead" attached to the instruction it completes. */
function instructionClauses(text: string, context?: FeedbackContext): { text: string; targetText: string }[] {
  const punctuationTokens = new Map<string, string>()
  const slotPattern = scheduleSlotPattern(context?.schedule)
  const protectedText = slotPattern
    ? text.replace(new RegExp(slotPattern, "giu"), (slotName) =>
        slotName.replace(/[.!?;]/g, (punctuation) => {
          const token = `\uE000${punctuationTokens.size}\uE001`
          punctuationTokens.set(token, punctuation)
          return token
        }),
      )
    : text
  const restoreSlotPunctuation = (value: string) =>
    [...punctuationTokens].reduce((restored, [token, punctuation]) => restored.replaceAll(token, punctuation), value)
  const parts = protectedText.split(new RegExp(`(${PLAN_CLAUSE_BOUNDARY.source})`))
  const clauses: { text: string; targetText: string }[] = []
  let separator = ""
  let readingClause = true
  for (const protectedPart of parts) {
    const part = restoreSlotPunctuation(protectedPart)
    if (readingClause) {
      const dependentSelection =
        /^\s*(?:please\s+)?(?:use|choose|prefer|serve|put|include)\b.*\binstead\b/.test(part) &&
        // "Instead of poha" supplies its own target, independently of a prior fact.
        !/\binstead\s+of\s+\S/.test(part) &&
        !new RegExp(
          `\\b${DAY_WORDS}\\b|\\b${MEAL_WORDS}\\b|(?<![\\p{L}\\p{N}_])${scheduleSlotPattern(context?.schedule) ?? "(?!)"}(?![\\p{L}\\p{N}_])`,
          "iu",
        ).test(part)
      if (dependentSelection && clauses.length > 0) clauses[clauses.length - 1].text += separator + part
      else clauses.push({ text: part, targetText: part })
    } else separator = part
    readingClause = !readingClause
  }
  return clauses
}

/** Keeps inventory facts separate from the plan instructions they accompany. */
function planFeedbackClauses(text: string, context: FeedbackContext): string[] {
  return instructionClauses(text.toLowerCase(), context).flatMap(({ text: clause }) => {
    if (!/^\s*(?:we (?:have|had)|there (?:are|is))\b|\b(?:inventory|pantry|stock)\b/.test(clause)) return [clause]
    // Ask the classifier itself whether the suffix is an instruction. This
    // includes day-, meal-, and dish-led preferences without another verb list.
    // Do this only for inventory clauses so a leading "Friday lunch, ..."
    // stays attached to its instruction and swaps keep both named days.
    for (const boundary of clause.matchAll(/,\s+|\b(?:and|but|so)\s+/g)) {
      const suffix = clause.slice(boundary.index + boundary[0].length)
      // "We have more pears and less paneer" shares its inventory subject.
      // Keep that quantity under the stock guard while still allowing an
      // independent qualitative request such as "less oily meals on Friday".
      if (inheritsInventoryQuantity(suffix)) continue
      if (isPlanChangeClause(suffix, context))
        return [clause.slice(0, boundary.index), ...planFeedbackClauses(suffix, context)]
    }
    return [clause]
  })
}

/** A quantity-led continuation inherits the inventory subject unless it describes meal quality. */
function inheritsInventoryQuantity(text: string): boolean {
  return (
    /^\s*(?:no\s+)?(?:more|less|fewer|some|enough|\d+)\b/.test(text) &&
    !/^\s*(?:less|more)\s+(?:oily|spicy|heavy|slow|wet|dry|variety|repetition)\b/.test(text)
  )
}

/** Uses the same dish-name recognition for primary targets and replacement sources. */
function mentionsDish(text: string, grid: MealGrid | null | undefined): boolean {
  return Object.values(grid ?? {}).some((slots) =>
    Object.values(slots).some((cell) => text.includes(cell.dish.toLowerCase())),
  )
}

/** Classifies a clause so inventory actions cannot borrow plan targets from unrelated facts. */
function isPlanChangeClause(text: string, context: FeedbackContext): boolean {
  // Eligibility belongs to the target, not to a replacement that might also
  // appear elsewhere in the grid. Rendering still keeps the full instruction.
  text = instructionClauses(text, context)[0]?.targetText ?? text
  // A pantry mention after an action can be a source, rather than its target.
  const inventoryDestination = /\b(?:remove|update)\b/.test(text)
    ? text
    : text.replace(/\bfrom\s+(?:the\s+)?(?:inventory|pantry|stock)\b/g, "")
  if (/\b(?:remove|add|put|update)\b.*\b(?:inventory|pantry|stock)\b/.test(inventoryDestination)) return false
  if (/^\s*(?:we (?:have|had)|there (?:are|is))\s+(?:more|less|fewer|no|some|enough|\d+)\b/.test(text)) return false
  if (/\b(?:make\s+(?:this|it)\s+better|(?:something|anything)\s+better)\b/.test(text)) return false
  if (isPlanConstraint(text)) return true
  const action = PLAN_ACTION.test(text)
  const destination = /\b(?:with|to|for|instead|from|on|into|another|other)\b/.test(text)
  const replacementSource = text.match(/\binstead\s+of\s+(.+)/)
  const slotPattern = scheduleSlotPattern(context.schedule)
  const targetWords = `(?:${DAY_WORDS}|${MEAL_WORDS}${slotPattern ? `|${slotPattern}` : ""})`
  // Destination qualifiers locate the new meal, not the dish being replaced.
  const sourceTarget = replacementSource?.[1].split(
    new RegExp(`\\s+(?:for|on|at)\\s+(?=(?:${targetWords})(?![\\p{L}\\p{N}_]))`, "iu"),
  )[0]
  const sourceNamesReviewedDish =
    replacementSource &&
    [context.recentPlan, context.feedbackReferencePlan].some((grid) => mentionsDish(sourceTarget ?? "", grid))
  const primaryInstruction = text.slice(0, replacementSource?.index)
  const primaryHasTarget =
    PLAN_TARGET.test(primaryInstruction) ||
    mentionsScheduleSlot(primaryInstruction, context.schedule) ||
    mentionsDish(primaryInstruction, context.recentPlan)
  // Keep a named source distinct from the destination, but validate it against
  // the projected revision base below. A generic contrast must not erase an
  // explicit meal or eligible named-dish target before "instead of".
  const applicabilityTarget =
    replacementSource && (sourceNamesReviewedDish || !primaryHasTarget) ? (sourceTarget ?? "") : text
  const mealOrDay = PLAN_TARGET.test(applicabilityTarget) || mentionsScheduleSlot(applicabilityTarget, context.schedule)
  // A move can rescue a dish from a closed day. A replacement of a removed dish
  // is already satisfied by projection and must not survive as stale feedback.
  const referencePlan = /\b(?:move|moving|shift)\b/.test(text)
    ? (context.feedbackReferencePlan ?? context.recentPlan)
    : context.recentPlan
  const dish = mentionsDish(applicabilityTarget, referencePlan)
  const selectedOption = /\b(?:prefer|choose|use|serve|put)\s+(?:the\s+)?[a-z][a-z -]*/.test(text)
  const specificPreference =
    /\b(?:less|more|lighter|faster|simpler|healthier|spicier)\b/.test(text) ||
    /\b(?:too|less|more)\s+(?:oily|spicy|heavy|slow|wet|dry)\b/.test(text)
  const namedDays = applicabilityTarget.match(new RegExp(`\\b${DAY_WORDS}\\b`, "g")) ?? []
  const namedMeals =
    applicabilityTarget.match(
      new RegExp(
        `(?<![\\p{L}\\p{N}_])(?:${slotPattern ? `${slotPattern}|` : ""}${MEAL_WORDS})(?![\\p{L}\\p{N}_])`,
        "giu",
      ),
    ) ?? []
  const explicitSwap =
    /\b(?:swap|switch|trade)\b/.test(text) && (new Set(namedDays).size >= 2 || new Set(namedMeals).size >= 2)
  return (
    explicitSwap ||
    (action && ((mealOrDay && destination) || dish || (mealOrDay && selectedOption))) ||
    (specificPreference && (mealOrDay || dish))
  )
}

/** Explicit plan-wide constraints do not need a replacement verb or a named cell. */
function isPlanConstraint(text: string): boolean {
  return PLAN_CONSTRAINT.test(text)
}

/** Matches requested destinations while preserving day/meal pairs and qualifiers. */
function concreteFeedbackMatchesChangedCell(
  item: FeedbackItem,
  changedCell: { day: string; slotId: string },
  candidate: MealPlanCandidate,
  context: MealPlanContext,
): boolean {
  return planFeedbackClauses(item.text, context).some((text) => {
    if (!isPlanChangeClause(text, context)) return false
    const currentDish = candidate.grid[changedCell.day]?.[changedCell.slotId]?.dish
    const currentDishMatches = currentDish !== undefined && text.includes(currentDish.toLowerCase())
    const priorDish = context.recentPlan?.[changedCell.day]?.[changedCell.slotId]?.dish
    const priorDishMatches = priorDish !== undefined && text.includes(priorDish.toLowerCase())
    const moving = /\b(?:move|moving|shift)\b/.test(text)
    // A move's destination follows "to" or "into" and ends before an optional
    // trailing source. Restrict matching to that phrase so source slots cannot
    // be mistaken for the destination regardless of which comes first.
    const destination = text.match(/\b(?:to|into)\s+(.+?)(?=\s+from\b|$)/)
    const targetText = moving ? (destination?.[1] ?? text) : text
    const namedDays = targetText.match(new RegExp(`\\b${DAY_WORDS}\\b`, "g")) ?? []
    const slotPattern = scheduleSlotPattern(context.schedule)
    const namedMeals =
      targetText.match(
        new RegExp(
          `(?<![\\p{L}\\p{N}_])(?:${slotPattern ? `${slotPattern}|` : ""}${MEAL_WORDS})(?![\\p{L}\\p{N}_])`,
          "giu",
        ),
      ) ?? []
    const dayMatches = (day: string) => changedCell.day.toLowerCase().startsWith(day.slice(0, DAY_ABBREVIATION_LENGTH))
    const slotMatches = (meal: string) => {
      const normalizedMeal = meal
        .toLowerCase()
        .trim()
        .replace(/[\s-]+/g, "-")
      const configuredSlot = context.schedule.slots.find(
        (slot) =>
          slot.name
            .toLowerCase()
            .trim()
            .replace(/[\s-]+/g, "-") === normalizedMeal || slot.id.toLowerCase() === normalizedMeal,
      )
      if (configuredSlot) return configuredSlot.id === changedCell.slotId
      return (
        changedCell.slotId.toLowerCase() === normalizedMeal ||
        changedCell.slotId.toLowerCase().includes(meal.replace(/\s+/g, "-").replace("snack-", "snack"))
      )
    }
    const pairs = [
      ...targetText.matchAll(
        new RegExp(
          `\\b(${DAY_WORDS})\\s+((?:${slotPattern ? `${slotPattern}|` : ""}${MEAL_WORDS}))(?![\\p{L}\\p{N}_])`,
          "giu",
        ),
      ),
    ]
    if (pairs.length > 1 && new Set(namedMeals).size > 1)
      return pairs.some((pair) => dayMatches(pair[1]) && slotMatches(pair[2]))
    if (namedDays.length > 0 && namedMeals.length > 0) return namedDays.some(dayMatches) && namedMeals.some(slotMatches)
    if (namedDays.length > 0) return namedDays.some(dayMatches)
    if (namedMeals.length > 0) return namedMeals.some(slotMatches)
    return moving ? currentDishMatches : currentDishMatches || priorDishMatches || isPlanConstraint(text)
  })
}

/** Locale-independent total ordering for two optional strings (empty sorts first). */
function compareOptional(a: string | undefined, b: string | undefined): number {
  const left = a ?? ""
  const right = b ?? ""
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Evaluates one structured meal-plan candidate against the household context.
 * Pure, synchronous, deterministic: returns typed failures and measurements,
 * never user-facing prose. Owns only rules with structured, reliable
 * semantics (see the meal-planning evaluation corpus plan, section 6).
 */
export function evaluateMealPlan(
  candidate: MealPlanCandidate,
  context: MealPlanContext,
  options: {
    /** Easy buys the semantic classifier judged not ordinary; merged with the deterministic token list. */
    nonOrdinaryEasyBuys?: readonly { item: string; detail: string }[]
  } = {},
): MealPlanEvaluation {
  const failures: MealPlanFailure[] = []
  const { schedule, profile, weeklyInventory, request } = context
  const coverage = computeCoverageSet(context)
  const closedDays = new Set(coverage.closedDays)
  const dayIndex = new Map(schedule.days.map((day, index) => [day, index]))
  const morningSlotIds = new Set(
    schedule.slots.filter((slot) => slot.packed || slot.id === "breakfast").map((slot) => slot.id),
  )
  const refs = cellsIn(candidate.grid)
  const refsByDay = new Map<string, GridCellRef[]>()
  for (const ref of refs) {
    const list = refsByDay.get(ref.day) ?? []
    list.push(ref)
    refsByDay.set(ref.day, list)
  }

  const clearExclusionTokens = new Set(profile.dietaryExclusions.map(normalizeIngredient))
  const dishIdentity = makeDishIdentity([
    ...(profile.mealDefinitions ?? []),
    ...(context.provisionalMealDefinitions ?? []),
  ])
  const unavailableItems = new Set(
    weeklyInventory.items.filter((item) => item.status === "unavailable").map((item) => normalizeIngredient(item.name)),
  )
  const knownItems = new Set([
    ...weeklyInventory.items
      .filter((item) => item.status !== "unavailable")
      .map((item) => normalizeIngredient(item.name)),
    ...profile.pantryBaseline.map(normalizeIngredient),
    ...candidate.easyBuys.map(normalizeIngredient),
  ])
  const priorWeekDishes = new Set(
    Object.values(context.priorWeekPlan ?? {}).flatMap((slots) =>
      Object.values(slots).map((cell) => dishIdentity(cell.dish)),
    ),
  )
  const favourites = new Set(profile.foodPreferences.favourites.map(dishIdentity))
  const requestedRepeats = new Set((context.requestedRepeats ?? []).map(dishIdentity))
  const persistentPolicies = context.customPolicies
    .filter((policy) => policy.scope === "persistent")
    .map(adaptLegacyPolicy)
  const policyRuleResults: PolicyRuleResult[] = []
  const validPolicies = persistentPolicies.filter((policy) => {
    const validation = customPolicySchema.safeParse(policy)
    if (validation.success) return true
    const issue = validation.error.issues[0]
    const ruleIndex = issue?.path[0] === "rules" && typeof issue.path[1] === "number" ? issue.path[1] : undefined
    const rules = Array.isArray(policy.rules) ? policy.rules : []
    const ruleId = ruleIndex === undefined ? undefined : rules[ruleIndex]?.id
    failures.push({
      code: "invalid_policy_configuration",
      policyId: policy.id,
      ...(ruleId ? { ruleId } : {}),
      detail: `invalid policy configuration for "${policy.id}"${ruleId ? ` rule "${ruleId}"` : ""}`,
    })
    return false
  })

  const presentCells = new Set(refs.map((ref) => `${ref.day}\u0000${ref.slotId}`))
  const allowedCells = new Set(coverage.required.map(({ day, slotId }) => `${day}\u0000${slotId}`))
  for (const cell of coverage.required) {
    if (!presentCells.has(`${cell.day}\u0000${cell.slotId}`)) {
      failures.push({
        code: "missing_slot",
        day: cell.day,
        slot: cell.slotId,
        detail: `no cell for ${cell.day} ${cell.slotId}`,
      })
    }
  }

  for (const ref of refs) {
    const { day, slotId, cell } = ref
    if (closedDays.has(day)) {
      failures.push({ code: "extra_slot_for_closed_day", day, slot: slotId, detail: `cell on closed day ${day}` })
    }
    if (coverage.droppedSlots.some((drop) => drop.day === day && drop.slotId === slotId)) {
      failures.push({ code: "extra_slot_for_half_day", day, slot: slotId, detail: `cell on half day ${day}` })
    }
    const droppedByHalfDay = coverage.droppedSlots.some((drop) => drop.day === day && drop.slotId === slotId)
    if (!allowedCells.has(`${day}\u0000${slotId}`) && !closedDays.has(day) && !droppedByHalfDay) {
      failures.push({ code: "unconfigured_cell", day, slot: slotId, detail: "cell is outside the configured schedule" })
    }
    for (const token of cell.items) {
      if (clearExclusionTokens.has(normalizeIngredient(token))) {
        failures.push({ code: "hard_exclusion", day, slot: slotId, detail: `ingredient "${token}" is excluded` })
      }
    }
    if (dayIndex.has(day) && !closedDays.has(day) && !cell.vegetarian) {
      failures.push({
        code: "non_vegetarian_school_meal",
        day,
        slot: slotId,
        detail: "non-vegetarian cell on a school day",
      })
    }
    const slot = effectiveMealSlot(context, day, slotId)
    if (slot?.maxCookMinutes != null && cell.cookMinutes > slot.maxCookMinutes) {
      failures.push({
        code: "slot_unsuitable",
        day,
        slot: slotId,
        detail: `cookMinutes ${cell.cookMinutes} exceeds slot maximum ${slot.maxCookMinutes}`,
      })
    }
    if (!profile.priorNightPrepAllowed && cell.priorNightPrep) {
      failures.push({
        code: "prior_night_prep_not_allowed",
        day,
        slot: slotId,
        detail: "prior-night prep is not allowed",
      })
    }
    for (const item of cell.items) {
      if (unavailableItems.has(normalizeIngredient(item))) {
        failures.push({
          code: "inventory_item_unavailable",
          day,
          slot: slotId,
          detail: `item "${item}" is unavailable`,
        })
      } else if (!knownItems.has(normalizeIngredient(item))) {
        failures.push({
          code: "inventory_item_unknown",
          day,
          slot: slotId,
          detail: `item "${item}" is not in inventory, pantry, or easy buys`,
        })
      }
    }
  }

  // Deterministic whole-word matches first; the classifier's semantic verdicts
  // cover categories the token list cannot enumerate. Deduped by item so an
  // item flagged by both produces a single failure.
  const prohibitedEasyBuys = new Map<string, string>()
  for (const buy of findProhibitedEasyBuys(candidate.easyBuys))
    prohibitedEasyBuys.set(buy, `easy buy "${buy}" is a long-shelf or specialty item, not an ordinary grocery item`)
  for (const { item, detail } of options.nonOrdinaryEasyBuys ?? [])
    if (!prohibitedEasyBuys.has(item)) prohibitedEasyBuys.set(item, detail)
  for (const detail of prohibitedEasyBuys.values()) failures.push({ code: "easy_buy_not_ordinary", detail })

  const morningCookByDay: Record<string, number> = {}
  const priorNightPrepByDay: Record<string, number> = {}
  for (const day of schedule.days) {
    if (closedDays.has(day)) continue
    const dayRefs = refsByDay.get(day) ?? []
    const morningCook = dayRefs.reduce(
      (sum, ref) => (morningSlotIds.has(ref.slotId) ? sum + ref.cell.cookMinutes : sum),
      0,
    )
    const prepCount = dayRefs.filter((ref) => ref.cell.priorNightPrep).length
    morningCookByDay[day] = morningCook
    priorNightPrepByDay[day] = prepCount
    if (morningCook > profile.morningCookingBudgetMinutes) {
      failures.push({
        code: "morning_capacity_exceeded",
        day,
        detail: `morning cook ${morningCook} exceeds budget ${profile.morningCookingBudgetMinutes}`,
      })
    }
    if (prepCount > MAX_PRIOR_NIGHT_PREP_PER_DAY) {
      failures.push({
        code: "prior_night_prep_limit",
        day,
        detail: `${prepCount} prior-night-prep cells exceed the daily limit of ${MAX_PRIOR_NIGHT_PREP_PER_DAY}`,
      })
    }
  }

  const revisionChangedCells: Array<{ day: string; slotId: string }> = []
  const revisionDishChangedCells: Array<{ day: string; slotId: string }> = []
  if (request.kind === "revision" && context.recentPlan) {
    const recent = context.recentPlan
    const positions = new Set<string>([
      ...Object.keys(candidate.grid).flatMap((day) =>
        Object.keys(candidate.grid[day] ?? {}).map((slotId) => `${day}\u0000${slotId}`),
      ),
      ...Object.keys(recent).flatMap((day) => Object.keys(recent[day] ?? {}).map((slotId) => `${day}\u0000${slotId}`)),
    ])
    for (const position of positions) {
      const [day, slotId] = position.split("\u0000") as [string, string]
      const before = recent[day]?.[slotId]
      const after = candidate.grid[day]?.[slotId]
      if (before === undefined || after === undefined || !cellsEqual(before, after)) {
        revisionChangedCells.push({ day, slotId })
      }
      if (after && (before === undefined || before.dish !== after.dish)) {
        revisionDishChangedCells.push({ day, slotId })
      }
    }
  }

  const weekDishCounts = new Map<string, number>()
  const dishLabels = new Map<string, string>()
  const candidateDishes = new Set<string>()
  for (const ref of refs) {
    const dishKey = dishIdentity(ref.cell.dish)
    candidateDishes.add(dishKey)
    dishLabels.set(dishKey, dishLabels.get(dishKey) ?? ref.cell.dish)
    weekDishCounts.set(dishKey, (weekDishCounts.get(dishKey) ?? 0) + 1)
  }
  const repeatedDishes = new Set<string>()
  for (const [dish, count] of weekDishCounts) {
    if (count > 1) repeatedDishes.add(dish)
  }
  const crossWeekCandidateDishes = new Set<string>()
  if (request.kind === "revision") {
    for (const { day, slotId } of revisionDishChangedCells) {
      const after = candidate.grid[day]?.[slotId]
      if (after) crossWeekCandidateDishes.add(dishIdentity(after.dish))
    }
  } else {
    for (const dish of candidateDishes) crossWeekCandidateDishes.add(dish)
  }
  // Escape hatch for cross-week variety: a fruit or dry snack that appears only in snack slots may
  // repeat from the previous week. This is deliberately narrow (snack slots only, cross-week only):
  // within-week distinctness and cooked-meal repeats are still enforced, so the model is not nudged
  // toward leaning on fruit snacks over introducing new ones.
  const snackSlotIds = new Set(schedule.slots.filter((slot) => slot.dry).map((slot) => slot.id))
  const snackOnlyDishes = new Set<string>()
  for (const ref of refs) {
    const dishKey = dishIdentity(ref.cell.dish)
    if (!snackSlotIds.has(ref.slotId)) snackOnlyDishes.delete(dishKey)
    else snackOnlyDishes.add(dishKey)
  }
  for (const dish of priorWeekDishes) {
    if (crossWeekCandidateDishes.has(dishIdentity(dish)) && !snackOnlyDishes.has(dishIdentity(dish))) {
      repeatedDishes.add(dishIdentity(dish))
    }
  }
  const dishRepeats = [...repeatedDishes]
    .filter((dish) => !favourites.has(dish) && !requestedRepeats.has(dish))
    .map((dish) => dishLabels.get(dish) ?? dish)
    .sort()
  for (const dish of dishRepeats) {
    failures.push({
      code: "dish_repeated",
      detail: `dish "${dish}" is repeated without a favourite or requested-repeat exemption`,
    })
  }
  for (const policy of validPolicies) {
    for (const rule of policy.rules ?? []) {
      if (rule.type !== "structured") continue
      const violations = [...weekDishCounts]
        .filter(([, count]) => count > rule.parameters.maxAppearances)
        .map(([identity, count]) => ({
          dish: dishLabels.get(identity) ?? identity,
          count,
          limit: rule.parameters.maxAppearances,
          cells: refs
            .filter((ref) => dishIdentity(ref.cell.dish) === identity)
            .map(({ day, slotId }) => ({ day, slot: slotId })),
        }))
      const disposition = violations.length ? rule.onFailure : "none"
      policyRuleResults.push({
        policyId: policy.id,
        ruleId: rule.id,
        evaluator: rule.evaluator,
        verdict: violations.length ? "violated" : "satisfied",
        disposition,
        evidence: violations,
      })
      if (disposition === "block")
        for (const violation of violations)
          failures.push({
            code: "dish_repeated",
            policyId: policy.id,
            ruleId: rule.id,
            detail: `dish "${violation.dish}" appears ${violation.count} times; limit is ${violation.limit}`,
          })
    }
  }

  if (context.requireUrgentUseEarly) {
    const urgentUseByDay = context.urgentUseByDay ?? DEFAULT_URGENT_USE_BY_DAY
    const urgentIndex = dayIndex.get(urgentUseByDay) ?? schedule.days.length
    for (const item of weeklyInventory.items.filter((entry) => entry.useNote === "use early")) {
      const useIndexes = refs
        .filter((ref) => ref.cell.items.some((value) => normalizeIngredient(value) === normalizeIngredient(item.name)))
        .map((ref) => dayIndex.get(ref.day) ?? Number.POSITIVE_INFINITY)
      const firstUseIndex = Math.min(...useIndexes)
      if (firstUseIndex > urgentIndex) {
        failures.push({
          code: "use_early_ignored",
          detail: `use-early item "${item.name}" is first used after ${urgentUseByDay}`,
        })
      }
    }
  }

  for (const policy of validPolicies) {
    const claimKeys =
      policy.rules === undefined
        ? [policy.id]
        : policy.rules.filter((rule) => rule.type === "free-form").map((rule) => policyClaimKey(policy.id, rule.id))
    for (const key of claimKeys)
      if (!Object.hasOwn(candidate.policyOutcomes, key) || !candidate.policyOutcomes[key]) {
        failures.push({
          code: "missing_policy_outcome",
          policyId: policy.id,
          detail: `no recorded outcome for persistent policy rule "${key}"`,
        })
      }
  }

  const feedbackItems = context.feedbackItems ?? []
  if (request.kind === "revision" && context.recentPlan) {
    const concretePlanFeedback = feedbackItems.some((item) => isConcretePlanFeedback(item, context))
    for (const { day, slotId } of revisionChangedCells) {
      const invalidatedByNewExclusion = context.revisionRepairableCells?.some(
        (cell) => cell.day === day && cell.slotId === slotId,
      )
      const scoped =
        invalidatedByNewExclusion ||
        concretePlanFeedback ||
        feedbackItems.some((item) => item.scope && inFeedbackScope(item.scope, day, slotId))
      if (!scoped) {
        failures.push({
          code: "unscoped_cell_changed",
          day,
          slot: slotId,
          detail: "cell changed outside feedback scope",
        })
      }
    }
    for (const item of feedbackItems) {
      const concrete = isConcretePlanFeedback(item, context)
      const explicitNoRepeat = planFeedbackClauses(item.text, context).some(isPlanConstraint)
      const constraintRefs = item.scope
        ? refs.filter(({ day, slotId }) => inFeedbackScope(item.scope ?? {}, day, slotId))
        : refs
      const constraintDishes = constraintRefs.map(({ cell }) => dishIdentity(cell.dish))
      const constraintSatisfied = !explicitNoRepeat || new Set(constraintDishes).size === constraintDishes.length
      const addressedByCell =
        constraintSatisfied &&
        (concrete
          ? revisionChangedCells.some((cell) => concreteFeedbackMatchesChangedCell(item, cell, candidate, context))
          : revisionChangedCells.some(({ day, slotId }) => item.scope && inFeedbackScope(item.scope, day, slotId)))
      const addressedByRationale =
        constraintSatisfied &&
        (concrete || item.scope) &&
        Object.values(candidate.policyOutcomes).some((outcome) => outcome.rationale.includes(item.id))
      if (!addressedByCell && !addressedByRationale) {
        failures.push({
          code: "unaddressed_feedback",
          day: item.scope?.day,
          detail: `feedback "${item.id}" is not addressed by a changed cell or outcome rationale`,
        })
      }
    }
  }

  const inventoryUsed = [...new Set(refs.flatMap((ref) => ref.cell.items))].sort()
  const measurements: MealPlanMeasurements = {
    morningCookByDay,
    morningCookMax: Object.values(morningCookByDay).reduce((max, value) => Math.max(max, value), 0),
    priorNightPrepByDay,
    priorNightPrepMax: Object.values(priorNightPrepByDay).reduce((max, value) => Math.max(max, value), 0),
    dishRepeatCount: dishRepeats.length,
    dishRepeats,
    inventoryUsed,
    easyBuyCount: candidate.easyBuys.length,
  }
  if (context.requireUrgentUseEarly) {
    const useIndexes = weeklyInventory.items
      .filter((item) => item.useNote === "use early")
      .flatMap((item) =>
        refs
          .filter((ref) =>
            ref.cell.items.some((value) => normalizeIngredient(value) === normalizeIngredient(item.name)),
          )
          .map((ref) => dayIndex.get(ref.day) ?? Number.POSITIVE_INFINITY),
      )
    const earliest = Math.min(...useIndexes)
    if (Number.isFinite(earliest)) measurements.urgentUseByDay = schedule.days[earliest]
  }

  failures.sort((a, b) => {
    const byCode = compareOptional(a.code, b.code)
    if (byCode !== 0) return byCode
    const byDay = compareOptional(a.day, b.day)
    if (byDay !== 0) return byDay
    const bySlot = compareOptional(a.slot, b.slot)
    if (bySlot !== 0) return bySlot
    return compareOptional(a.detail, b.detail)
  })

  return {
    pass: failures.length === 0,
    failures,
    measurements,
    ...(policyRuleResults.length ? { policyRuleResults } : {}),
  }
}
