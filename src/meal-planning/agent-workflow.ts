import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers"
import { acceptedOutputSchema, weekContextExtractionInputSchema } from "../agent/meal-planning"
import {
  type MealPlanningAgentSessionResult,
  type MealPlanningTerminalOutcome,
  resolveWeekContextUpdate,
  runMealPlanningAgentSession,
} from "../agent/meal-planning-session"
import { computeVersionCost, formatCostLine } from "../core/cost"
import { createInteractionRouter, type InteractionRegistration } from "../core/interaction-router-client"
import { localDateAt } from "../core/time"
import { type Env, INTERACTION_KIND, type LLMUsage, type WorkflowInteractionKind } from "../core/types"
import { ProfileConfigurationError, requireUserProfile } from "../core/user-profile"
import { isWorkflowInterruption, waitForWorkflowEvent } from "../core/workflow-events"
import { createTelegramClient } from "../integrations/telegram"
import { createToolProvider, type ToolConversationMessage, type ToolProviderRequestEvent } from "../providers"
import { createOpenRouterDecisionsClient } from "../providers/openrouter-decisions"
import { logRuntime } from "../runtime/logging"
import { stripNullProperties } from "../runtime/tool-runner"
import { computeCoverageSet, projectEligibleGrid } from "./coverage"
import { createEasyBuyClassifier, type PolicyVerificationDiagnostic } from "./easy-buy-classifier"
import { applicablePlanFeedback, isConcretePlanFeedback } from "./evaluation"
import { effectiveMealSlot, HALF_DAY_SNACK_MAX_COOK_MINUTES, isHalfDay } from "./half-day"
import { normalizeIngredient } from "./ingredient-normalization"
import {
  MEAL_AGENT_UNAVAILABLE,
  MEAL_FEEDBACK_NOT_APPLIED,
  MEAL_NO_CHANGES,
  MEAL_OPEN_FEEDBACK_PROMPT,
  MEAL_PLAN_GENERATING,
  MEAL_PLANNING_CANCELED,
  MEAL_PLANNING_INCOMPLETE,
  MEAL_RETRY_OFFER,
  MEAL_RETRY_RESUBMIT_NOTICE,
  MEAL_RETRY_WEEK_CLOSED,
  MEAL_REVISION_ATTEMPTS_EXHAUSTED,
  MEAL_STALE_PLAN,
  mealRetryNotice,
  renderPlanLaunchMessage,
} from "./messages"
import { adaptLegacyPolicy } from "./policy-rules"
import { MEAL_RETRY_CALLBACK_PREFIX, MEAL_RETRY_LIFETIME_MS, type MealRetryOutcome } from "./retry-store"
import { validateMealSchedule } from "./schedule"
import { mealSessionReferences } from "./session-references"
import {
  type ActivePlanRecord,
  createMealPlanningStore,
  type FeedbackBatchRecord,
  type MealPlanningStore,
  type MealPlanRecord,
  type MealPlanVersionRecord,
  PlanWeekClosedError,
  type PromotePlanVersionInput,
  type PromotePlanVersionResult,
  type StoredMealProfile,
  type VersionUsage,
} from "./store"
import { coerceSubmission, type Submission } from "./submissions"
import type { FeedbackItem, FeedbackTarget, MealDefinition, MealPlanCandidate, MealPlanContext } from "./types"
import { enrichLunchVideos } from "./video"
import {
  pinnedPlanningWeekEnd,
  previousPlanningWeekStart,
  type ResolvedPlanningWeek,
  resolvePlanningWeek,
} from "./week"
import type { MealPlanningWorkflowParams } from "./workflow"

const MEAL_PLANNING_TIMEZONE_DEFAULT = "Asia/Kolkata"
const MEAL_PLANNING_TTL_MS = 1_800_000 // 30 minutes: one bounded planning session
const MEAL_PLAN_GENERATION_LEASE_MS = MEAL_PLANNING_TTL_MS + MEAL_PLANNING_TTL_MS // planning plus enrichment, with crash expiry
const MEAL_CLARIFICATION_TTL_MS = 900_000 // 15 minutes: clarification prompt lifetime
const MEAL_FEEDBACK_REPLY_TTL_MS = 900_000 // 15 minutes: feedback prompt lifetime
const MEAL_PLANNING_GROUP = "meal-planning"
const MEAL_MAX_SESSION_TURNS = 10
const MAX_RETRY_PROFILE_ATTEMPTS = 3
const MILLISECONDS_PER_SECOND = 1_000
const TRANSCRIPT_TEXT_MAX_CHARACTERS = 4_000
const MEAL_PLANNER_PROVIDER = "openrouter"
const MEAL_PLANNER_MODEL = "~openai/gpt-luna-latest"
const ZERO_USAGE: LLMUsage = { inputTokens: 0, outputTokens: 0 }
const WEEK_CONTEXT_EXTRACTION_PROMPT = `Extract only concrete week-scoped facts from the parent's message. Return inventoryChanges for ingredients the parent says they have or do not have, using status available or unavailable, and exceptionAdds for explicit holidays, half-days, full school days, or schedule changes. When the parent explicitly says a recurring half-day is a full school day for this week, emit full_day for that day. For a half-day, always omit mealSlots; half-day coverage follows the saved schedule slot behavior. Do not assume school-lunch is the dropped slot. Ignore whether the parent used a singular or plural spelling: always force every ingredient name into its singular canonical form (for example, output "carrot" even when the parent says "carrots"). Use the exact schedule day and slot identifiers supplied below (for example, use "Mon" rather than "Monday" and "school-lunch" rather than "lunch"). Do not infer facts, add pantry staples, or plan meals. Return empty arrays when no such fact is stated.`

/** Render week context extraction prompt. */
export function renderWeekContextExtractionPrompt(context: Pick<MealPlanContext, "schedule">): string {
  return `${WEEK_CONTEXT_EXTRACTION_PROMPT}\nSchedule days: ${context.schedule.days.join(", ")}\nRecurring half days: ${context.schedule.halfDays?.join(", ") || "none"}\nMeal slots: ${context.schedule.slots.map((slot) => slot.id).join(", ")}`
}

/** Find retained cells that no longer comply with current hard profile rules. */
export function findRevisionRepairableCells(
  candidate: MealPlanCandidate,
  profile: MealPlanContext["profile"],
): Array<{ day: string; slotId: string }> {
  return Object.entries(candidate.grid).flatMap(([day, cells]) =>
    Object.entries(cells)
      .filter(
        ([, cell]) =>
          (!profile.priorNightPrepAllowed && cell.priorNightPrep) ||
          cell.items.some((item) =>
            profile.dietaryExclusions.some((excluded) => normalizeIngredient(item) === normalizeIngredient(excluded)),
          ),
      )
      .map(([slotId]) => ({ day, slotId })),
  )
}

export interface MealPlanningLiveEvent {
  interactionKind?: WorkflowInteractionKind
  source?: "telegram-text" | "telegram-reply" | "mini-app"
  text?: string
  messageId?: number
  interactionId?: string
  version?: number
  /** Server-owned Mini App batch identity; never accepted from ordinary Telegram text. */
  feedbackBatchId?: string
  /** The version the Mini App saw when its server-side batch was accepted. */
  baseVersion?: number
  /** Structured per-cell submissions delivered by the iteration-2 mini-app. */
  items?: Array<{ id: string; text: string; target?: FeedbackTarget; scope?: { day?: string; slot?: string } }>
}

type PlanningOutcome =
  | { kind: "proposed"; propose: Extract<MealPlanningTerminalOutcome, { kind: "propose_plan" }> }
  | {
      kind: "week_context_updated"
      update: Extract<MealPlanningTerminalOutcome, { kind: "update_week_context" }>["update"]
    }
  | { kind: "abandoned" }
  | { kind: "exhausted"; noticeStep: string }

/** Render meal definition. */
function renderMealDefinition(meal: MealDefinition, reference: string): string {
  return JSON.stringify({
    id: reference,
    name: meal.name,
    suitableSlots: meal.suitableSlots,
    halfDaySnack: meal.halfDaySnack ?? false,
    packedFood: meal.packedFood ?? null,
    typicalCookMinutes: meal.typicalCookMinutes,
    priorNightPrep: meal.priorNightPrep,
    requiredIngredients: meal.requiredIngredients,
    permittedIngredientChoices: [...meal.optionalIngredients, ...(meal.allowedIngredientChoices ?? [])],
  })
}

/** Render inventory item. */
function renderInventoryItem(item: MealPlanContext["weeklyInventory"]["items"][number]): string {
  const annotations = [item.status === "available" ? undefined : item.status, item.quantityNote, item.useNote].filter(
    (value): value is string => Boolean(value),
  )
  return annotations.length ? `${item.name} (${annotations.join("; ")})` : item.name
}

/** Renders revision feedback without exposing its opaque storage identifier. */
export function renderRevisionFeedback(items: FeedbackItem[]): string {
  if (items.length === 0) return "- No submitted feedback."
  return items
    .map((item) => {
      if (item.target?.kind === "plan") return `- Feedback for the whole plan: ${item.text}`
      if (item.target?.kind === "cell") return `- Feedback for ${item.target.day} ${item.target.slot}: ${item.text}`
      const scope = item.scope
      if (scope?.day && scope.slot) return `- Feedback for ${scope.day} ${scope.slot}: ${item.text}`
      if (scope?.day) return `- Feedback for every meal on ${scope.day}: ${item.text}`
      if (scope?.slot) return `- Feedback for every ${scope.slot}: ${item.text}`
      return `- Plan-wide feedback: ${item.text}`
    })
    .join("\n")
}

/** Sums two LLM usage records. */
function addUsage(left: LLMUsage, right: LLMUsage, hasLeftUsage: boolean): LLMUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(!hasLeftUsage
      ? right.reportedCostUsd === undefined
        ? {}
        : { reportedCostUsd: right.reportedCostUsd }
      : left.reportedCostUsd === undefined && right.reportedCostUsd === undefined
        ? {}
        : typeof left.reportedCostUsd === "number" && typeof right.reportedCostUsd === "number"
          ? { reportedCostUsd: left.reportedCostUsd + right.reportedCostUsd }
          : { reportedCostUsd: null }),
  }
}

/** Records one generated plan version's token usage under the meal-planner model, plus any reported classifier cost. */
function makeVersionUsage(usage: LLMUsage, decisionsCostUsd: number | null = 0): VersionUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    model: MEAL_PLANNER_MODEL,
    costUsd:
      typeof usage.reportedCostUsd === "number" && decisionsCostUsd !== null
        ? usage.reportedCostUsd + decisionsCostUsd
        : null,
  }
}

/** Renders neutral temporal facts so the planner can resolve relative dates against its active school week. */
export function renderPlanningTimeContext(
  currentInstant: Date,
  timezone: string,
  weekStart: string,
  weekEnd: string,
): string {
  return [
    `Current instant: ${currentInstant.toISOString()}`,
    `Time zone: ${timezone}`,
    `Planning-week start: ${weekStart}`,
    `Planning-week end: ${weekEnd}`,
  ].join("\n")
}

/** Renders the household operating context the planning model must see (profile, schedule, policies, week state). */
export function renderHouseholdContext(context: MealPlanContext): string {
  const p = context.profile
  const references = mealSessionReferences(context)
  const lines = [
    `Household operating context:`,
    `- Schedule days: ${context.schedule.days.join(", ")}`,
    `- Recurring half days: ${context.schedule.halfDays?.join(", ") || "none"}`,
    `- Slots: ${context.schedule.slots
      .map(
        (s) =>
          `${s.id} (${s.packed ? "packed" : "not packed"}, ${s.dry ? "dry" : "not dry"}, maxCookMinutes: ${s.maxCookMinutes ?? "unlimited"})`,
      )
      .join(", ")}`,
    `- Effective coverage: ${computeCoverageSet(context)
      .required.map(({ day, slotId }) => `${day} ${slotId}`)
      .join(", ")}`,
    ...context.schedule.days
      .filter((day) => isHalfDay(context, day))
      .map((day) => {
        const rules = context.schedule.slots.flatMap((slot) => {
          const effective = effectiveMealSlot(context, day, slot.id)
          if (!effective) return [`${slot.id}: omit`]
          const behavior = slot.halfDayBehavior
          return behavior?.action === "quick"
            ? [`${slot.id}: keep, max ${behavior.maxCookMinutes} cook minutes`]
            : [`${slot.id}: keep`]
        })
        return `- Half-day rules for ${day}: ${rules.join("; ")}`
      }),
    `- Dietary exclusions (hard): ${p.dietaryExclusions.join(", ") || "none"}`,
    `- Established meal definitions (one JSON record per available catalog meal; select only by id):\n${
      (p.mealDefinitions ?? [])
        .filter((meal) => meal.status === "established")
        .map((meal) => `    ${renderMealDefinition(meal, references.byId.get(meal.id) ?? "")}`)
        .join("\n") || "    none"
    }`,
    `- Plan-local provisional definitions (one JSON record per reusable meal):\n${
      (context.provisionalMealDefinitions ?? [])
        .filter((meal) => meal.status === "provisional")
        .map((meal) => `    ${renderMealDefinition(meal, references.provisionalById.get(meal.id) ?? "")}`)
        .join("\n") || "    none"
    }`,
    `- Food preferences: favourites = ${p.foodPreferences.favourites.join(", ") || "none"}, avoid = ${p.foodPreferences.avoid.join(", ") || "none"}`,
    `- New foods allowed: ${p.allowNewFoods ? "yes" : "no"}`,
    `- Sensory guidelines: ${p.sensoryGuidelines.join(", ") || "none"}`,
    `- Morning cook budget: ${p.morningCookingBudgetMinutes} minutes per day`,
    `- Prior-night prep allowed: ${p.priorNightPrepAllowed ? "yes" : "no"}`,
    `- Pantry baseline: ${p.pantryBaseline.join(", ") || "none"}`,
  ]
  for (const scope of ["persistent", "current_week"] as const) {
    const policies = context.customPolicies.filter((policy) => policy.scope === scope)
    if (policies.length) {
      lines.push(
        scope === "persistent"
          ? "- Persistent custom policies:"
          : "- Current-week policies (context only; no policy claim required):",
      )
      for (const policy of policies) {
        const effective = adaptLegacyPolicy(policy)
        lines.push(`    [${policy.id}] ${policy.label}${effective.rules === undefined ? `: "${policy.value}"` : ""}`)
        if (Array.isArray(effective.rules))
          for (const rule of effective.rules) {
            if (!rule || typeof rule !== "object") continue
            if (rule.type === "structured")
              lines.push(
                `      [${rule.id}] ${rule.evaluator}: ${JSON.stringify(rule.parameters)}${scope === "persistent" ? "; server evaluated" : ""}`,
              )
            else if (rule.type === "free-form")
              lines.push(
                `      [${rule.id}] free-form: "${rule.instruction}"${scope === "persistent" ? `; submit a claim using policyId ${policy.id} and ruleId ${rule.id}` : ""}`,
              )
          }
      }
    }
  }
  lines.push(`- Weekly inventory: ${context.weeklyInventory.items.map(renderInventoryItem).join(", ") || "none"}`)
  if (context.weeklyInventory.notes.length) lines.push(`  inventory notes: ${context.weeklyInventory.notes.join("; ")}`)
  if (context.weeklyExceptions.items.length) {
    lines.push(`- Weekly exceptions:`)
    for (const exception of context.weeklyExceptions.items) {
      const appliesTo = exception.appliesTo
      const target = appliesTo ? ` (${[appliesTo.day, ...(appliesTo.mealSlots ?? [])].filter(Boolean).join(", ")})` : ""
      lines.push(`    ${exception.kind}${target}: "${exception.instruction}"`)
    }
  }
  const quickSlots = context.schedule.slots.filter((slot) => slot.halfDayBehavior?.action === "quick")
  for (const slot of quickSlots) {
    const candidates = (p.mealDefinitions ?? []).filter(
      (meal) =>
        meal.status === "established" &&
        (!meal.halfDaySnack || meal.typicalCookMinutes <= HALF_DAY_SNACK_MAX_COOK_MINUTES) &&
        (meal.suitableSlots.includes(slot.id) || meal.halfDaySnack),
    )
    lines.push(
      `- Quick half-day slot ${slot.id} candidates (max ${slot.halfDayBehavior?.action === "quick" ? slot.halfDayBehavior.maxCookMinutes : 0} cook minutes): ${candidates.map((meal) => `${references.byId.get(meal.id) ?? meal.id} (${meal.name})`).join(", ") || "none"}`,
    )
  }
  lines.push(`- Request kind: ${context.request.kind}`)
  if (context.recentPlan) {
    lines.push(`- Current plan (change only the cells feedback targets):`)
    for (const [day, cells] of Object.entries(context.recentPlan)) {
      for (const [slot, cell] of Object.entries(cells)) {
        lines.push(
          `    ${day} ${slot}: ${cell.dish} (items: ${cell.items.join(", ")}; cook ${cell.cookMinutes} min; prior-night prep: ${cell.priorNightPrep ? "yes" : "no"})`,
        )
      }
    }
  }
  if (context.revisionRepairableCells?.length) {
    lines.push(
      `- Required profile-rule repairs (replace only these cells to remove an ingredient excluded by current dietary rules or prior-night prep that current settings do not allow): ${context.revisionRepairableCells.map(({ day, slotId }) => `${day} ${slotId}`).join(", ")}`,
    )
  }
  if (context.priorWeekPlan) {
    lines.push(`- Previous week's dishes (avoid repeating cooked meals unless exempt):`)
    for (const [day, cells] of Object.entries(context.priorWeekPlan)) {
      lines.push(
        `    ${day}: ${Object.entries(cells)
          .map(([slot, cell]) => `${slot}: ${cell.dish}`)
          .join(", ")}`,
      )
    }
  }
  return lines.join("\n")
}

/** Finds provisional dishes directly targeted by explicit rejection feedback. */
export function explicitRejectedMealIds(items: FeedbackItem[], definitions: MealDefinition[]): string[] {
  const normalize = (text: string) => text.trim().toLowerCase().replace(/’/gu, "'").replace(/\s+/gu, " ")
  const rejection = "reject|do not want|don't want|do not like|don't like|never serve|remove"
  const otherAction =
    "add|use|keep|like|prefer|serve|move|swap|choose|include|put|make|change|switch|do not remove|don't remove"
  const actionPrefix = "(?:please )?(?:i |we )?"
  const actionWords = `${rejection}|${otherAction}`
  const leadingAction = new RegExp(`^${actionPrefix}(${actionWords}) `, "u")
  // These boundaries identify candidate clauses. Their targets must still prove independence.
  const actionBoundary = new RegExp(
    `(?:,\\s*(?:(?:and|but) )?|\\s+(?:and|but) )(?=${actionPrefix}(?:${actionWords}) )`,
    "u",
  )
  const contrast = /,?\s+but\s+(?=[^,;.!?]+ is fine$)/u
  const rejectsDish = new RegExp(`^(?:${rejection})$`, "u")
  const schedule =
    /^(?:on|to|for|from|except on) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?: instead)?$/u
  const names = definitions
    .flatMap((definition) =>
      [definition.name, ...(definition.aliases ?? [])].map((name) => ({ definition, name: normalize(name) })),
    )
    .filter(({ name }) => name.length > 0)
    .sort((left, right) => right.name.length - left.name.length)
  const parseTargets = (text: string, allowSchedule: boolean): MealDefinition[] | null => {
    const targets: MealDefinition[] = []
    while (text) {
      const target = text.replace(/^(?:the|a|an) /u, "")
      const longest = names.find(({ name }) => target.startsWith(name) && /^[\s,]|^$/u.test(target.slice(name.length)))
      if (!longest) return null
      const ambiguous = names.some(
        ({ name, definition }) => name === longest.name && definition.id !== longest.definition.id,
      )
      if (ambiguous) return null
      targets.push(longest.definition)
      const suffix = target.slice(longest.name.length).trimStart()
      if (!suffix || /^(?:,\s*)?please$/u.test(suffix) || (allowSchedule && schedule.test(suffix))) return targets
      const separator = /^(?:,\s*(?:and )?|and )/u.exec(suffix)
      if (!separator) return null
      text = suffix.slice(separator[0].length)
    }
    return null
  }

  const matches = new Set<string>()
  const preserved = new Set<string>()
  feedback: for (const item of items) {
    // A cell edit can leave the same dish elsewhere in the week.
    if (item.target?.kind === "cell" || item.scope) continue
    const rejected = new Set<string>()
    for (const sentence of normalize(item.text).split(/[;.!?]+/u)) {
      const statement = sentence.trim()
      if (!statement || /^(?:thanks|thank you)$/u.test(statement)) continue
      const clauses = statement
        .replace(/^(?:and|but|then|instead),? /u, "")
        .split(contrast)
        .flatMap((part) => part.split(actionBoundary))
      for (const part of clauses) {
        const clause = part.trim()
        const cue = leadingAction.exec(clause)
        const isRejection = Boolean(cue && rejectsDish.test(cue[1]))
        const actionTarget = cue ? clause.slice(cue[0].length) : clause.replace(/ is fine$/u, "")
        const targetText = cue && !isRejection ? actionTarget.replace(/ instead$/u, "") : actionTarget
        const planWideRejection = isRejection ? parseTargets(targetText, false) : null
        const targets = planWideRejection ?? (cue || targetText !== clause ? parseTargets(targetText, true) : null)
        // Any unmatched instruction can qualify or reverse an earlier removal.
        // Leave the entire item to revision unless every substantive clause is understood.
        if (!targets) continue feedback
        for (const target of targets) {
          if (!planWideRejection) preserved.add(target.id)
          else if (target.status === "provisional") rejected.add(target.id)
        }
      }
    }
    for (const id of rejected) matches.add(id)
  }
  return [...matches].filter((id) => !preserved.has(id))
}

/**
 * Runs the bounded meal-planning workflow: load household state, resolve the
 * target week, run the planning-agent session (with 15-min clarification
 * prompts), persist the plan atomically via the D1 store, send the plan
 * message with a persistent [Give feedback] button, then complete. Each
 * feedback submission starts its own bounded revision run. Evaluator-gated
 * persistence: `propose_plan` already requires a passing evaluation, and
 * promotion is CAS-guarded on `current_version` (a stale revision changes
 * nothing and surfaces `meal-stale-plan`).
 */
export async function runAgentCenteredMealPlanningWorkflow(
  env: Env,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  step: WorkflowStep,
): Promise<void> {
  logRuntime(env, { workflow: event.instanceId, event: "meal-planning-workflow-run", outcome: "started" })
  const store = createStore(env)
  const retryIdentity = event.payload.retry?.identity
  let timezone: string
  try {
    const profile = (await step.do("meal-planning-time-zone", async () => {
      try {
        return {
          configured: true as const,
          timezone: (await requireUserProfile(env)).timezone || MEAL_PLANNING_TIMEZONE_DEFAULT,
        }
      } catch (error) {
        if (isWorkflowInterruption(error)) throw error
        if (error instanceof ProfileConfigurationError) return { configured: false as const }
        throw error
      }
    })) as { configured: true; timezone: string } | { configured: false }
    if (!profile.configured) {
      if (retryIdentity) {
        await settleMealRetryRejection(env, step, store, retryIdentity, event.payload.chatId, "start-failed")
      } else {
        await notify(
          env,
          step,
          event.payload.chatId,
          "Kipp profile setup is incomplete. Please contact the operator to configure it, then try again.",
          "meal-planning-profile-setup-required",
        )
      }
      return
    }
    timezone = profile.timezone
  } catch (error) {
    if (isWorkflowInterruption(error)) throw error
    if (!retryIdentity) throw error
    await settleMealRetryRejection(env, step, store, retryIdentity, event.payload.chatId, "start-failed")
    return
  }

  const admission = await prepareMealGeneration(env, step, event, store, timezone)
  if (!admission) return
  const { profile, week, cutoff } = admission
  const generationId = event.instanceId
  let generationFinished = false
  try {
    if (retryIdentity) {
      const started = await stepDo(step, "meal-retry-mark-planning-started", () =>
        store.markMealRetryPlanningStarted(retryIdentity),
      )
      if (!started) return
    }
    if (event.payload.telegramUpdateId !== undefined || event.payload.retry) {
      await notify(env, step, event.payload.chatId, "Planning that now.", "meal-planning-generation-admitted").catch(
        () => logRuntime(env, { workflow: generationId, event: "meal-planning-admission-notice", outcome: "failed" }),
      )
    }
    const recent = await stepDo(step, "meal-planning-read-recent", () => store.activePlan(event.payload.chatId))
    const priorWeek = await stepDo(step, "meal-planning-read-prior-week", () =>
      store.latestPlanForWeek(event.payload.chatId, previousPlanningWeekStart(week.weekStart, timezone)),
    )

    // Week-scoped facts belong to the target week only. The active plan may still
    // target a previous week (it is only replaced when the new plan is created),
    // so seeding from it unconditionally would carry last week's inventory and
    // holidays into the new plan. Same-week re-invocation keeps them; a different
    // target week starts fresh and extraction re-adds only restated facts.
    const sameWeekPlan = recent?.plan.weekStart === week.weekStart ? recent : null
    const baseContext: MealPlanContext = {
      schedule: profile.schedule,
      profile: profile.profile,
      customPolicies: profile.customPolicies,
      weeklyInventory: sameWeekPlan?.plan.weeklyInventory ?? { items: [], notes: [] },
      weeklyExceptions: sameWeekPlan?.plan.weeklyExceptions ?? { items: [] },
      priorWeekPlan: priorWeek?.version.candidate.grid ?? null,
      // Provisional meals are owned by a plan version. They may be reused by a
      // revision of that plan, but must never leak into a new initial plan.
      provisionalMealDefinitions: [],
      request: { kind: "initial_plan", text: event.payload.requestText },
    }
    const { context, usage: extractionUsage } = await extractInitialWeekContext(env, step, event, baseContext)
    const messages: ToolConversationMessage[] = [
      {
        role: "user",
        text: `${renderPlanningTimeContext(new Date(), timezone, week.weekStart, week.weekEnd)}\n${retryDateReference(event.payload)}Request: ${event.payload.requestText || "/mealplan"}\n\n${renderHouseholdContext(context)}`,
      },
    ]
    const planning = await runPlanningSession(env, step, event, {
      context,
      messages,
      isRevision: false,
      occurrence: "initial",
    })
    if (planning.outcome.kind === "exhausted") {
      generationFinished = await offerMealRetry(
        env,
        step,
        event,
        store,
        { ...week, timezone },
        cutoff,
        planning.outcome.noticeStep,
      )
      return
    }
    if (planning.outcome.kind !== "proposed") return
    const outcome = planning.outcome

    // Optional enrichment must precede the persist batch: version rows are insert-only (§8).
    const enriched = await stepDo(step, "meal-planning-video-enrich", () =>
      enrichLunchVideos(env, outcome.propose.candidate),
    )

    const created = await stepDo(step, "meal-planning-create-plan", async () => {
      const planId = `mealplan-${event.payload.chatId}-${crypto.randomUUID()}`
      try {
        return await store.createActivePlan({
          planId,
          chatId: event.payload.chatId,
          weekStart: week.weekStart,
          weekEnd: week.weekEnd,
          retryWeekCutoff: cutoff,
          timezone,
          schedule: context.schedule,
          establishedMealDefinitions:
            context.profile.mealDefinitions?.filter((definition) => definition.status === "established") ?? [],
          instanceId: event.instanceId,
          generationId,
          profileConfigurationVersion: profile.configurationVersion,
          candidate: enriched.candidate,
          video: enriched.video,
          evaluation: outcome.propose.evaluation,
          weeklyInventory: outcome.propose.weeklyInventory,
          weeklyExceptions: outcome.propose.weeklyExceptions,
          provisionalMealDefinitions: outcome.propose.provisionalMealDefinitions,
          usage: makeVersionUsage(
            addUsage(extractionUsage ?? ZERO_USAGE, planning.usage, extractionUsage !== null),
            planning.decisionsCostUsd,
          ),
          allowNewFoodsSnapshot: profile.profile.allowNewFoods,
          recurringHalfDaysSnapshot: context.schedule.halfDays ?? [],
        })
      } catch (error) {
        if (error instanceof PlanWeekClosedError) return "week-closed" as const
        if (error instanceof Error && error.message.startsWith("meal profile changed during plan generation"))
          return "profile-changed" as const
        if (error instanceof Error && error.message.startsWith("generation lease missing or expired")) return null
        throw error
      }
    })
    if (created === "profile-changed") {
      await notify(
        env,
        step,
        event.payload.chatId,
        "Your household settings changed while the plan was being generated. Run /mealplan again to use the latest settings.",
        "meal-planning-profile-changed",
      )
      return
    }
    if (created === "week-closed") {
      await notify(env, step, event.payload.chatId, MEAL_RETRY_WEEK_CLOSED, "meal-planning-notify-week-closed")
      return
    }
    if (!created) return
    const persisted = created
    await stepDo(step, "meal-planning-finish-generation-lease", () =>
      store.finishPlanGeneration(event.payload.chatId, generationId),
    )
    generationFinished = true

    await sendPlanAndRegister(
      env,
      step,
      event,
      profile,
      persisted.plan,
      persisted.version,
      persisted.generation,
      "initial",
    )
  } finally {
    if (!generationFinished)
      await stepDo(step, "meal-planning-fail-generation-lease", () =>
        store.finishPlanGeneration(event.payload.chatId, generationId, true),
      )
  }
}

/** Settles an owned meal Retry and sends the existing recovery guidance. */
async function settleMealRetryRejection(
  env: Env,
  step: WorkflowStep,
  store: MealPlanningStore,
  identity: NonNullable<MealPlanningWorkflowParams["retry"]>["identity"],
  chatId: string,
  rejection: MealRetryOutcome,
): Promise<void> {
  if (rejection === "stale" || rejection === "used") return
  const outcome = await stepDo(step, "meal-retry-settle-rejection", () => store.rejectMealRetry(identity, rejection))
  if (outcome !== "stale" && outcome !== "used")
    await notify(env, step, chatId, mealRetryNotice(outcome), "meal-retry-notify-rejection")
}

/** Applies admission and current household validation before any provider calls. */
async function prepareMealGeneration(
  env: Env,
  step: WorkflowStep,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  store: MealPlanningStore,
  timezone: string,
): Promise<{ profile: StoredMealProfile; week: ResolvedPlanningWeek; cutoff?: string } | null> {
  const { chatId, invokedAtMs, requestText, telegramMessageId, telegramUpdateId, retry } = event.payload
  const generationId = event.instanceId
  const lease = () => ({
    chatId,
    generationId,
    expiresAt: new Date(Date.now() + MEAL_PLAN_GENERATION_LEASE_MS).toISOString(),
  })
  if (!retry) {
    const profile = await stepDo(step, "meal-planning-load-profile", () => store.loadOrCreateProfile(chatId))
    const issues = validateMealSchedule(profile.schedule, profile.profile)
    if (issues.length) {
      await notify(
        env,
        step,
        chatId,
        `Your meal schedule needs an eligible established meal for each slot when new foods are disabled. ${issues.join("; ")}`,
        "meal-planning-invalid-schedule",
      )
      return null
    }
    const week = resolvePlanningWeek(invokedAtMs, timezone, requestText, profile.schedule)
    const admitted = await stepDo(step, "meal-planning-start-generation-lease", () =>
      store.admitMealCommand({
        ...lease(),
        invokedAtMs,
        updateOrder: telegramUpdateId ?? telegramMessageId,
      }),
    )
    if (!admitted) return null
    return { profile, week }
  }

  const { identity, week: original } = retry
  if (identity.chatId !== chatId || identity.workflowId !== generationId) return null
  let rejection: MealRetryOutcome = "start-failed"
  try {
    for (let attempt = 0; attempt < MAX_RETRY_PROFILE_ATTEMPTS; attempt++) {
      const profile = await stepDo(step, `meal-retry-load-profile-${attempt}`, () => store.loadOrCreateProfile(chatId))
      const timezoneChanged = timezone !== original.timezone
      const weekEnd = timezoneChanged
        ? original.weekEnd
        : pinnedPlanningWeekEnd(original.weekStart, timezone, profile.schedule)
      const cutoff = weekEnd < original.weekEnd ? weekEnd : original.weekEnd
      const issues = validateMealSchedule(profile.schedule, profile.profile)
      const outcome = await stepDo(step, `meal-retry-admit-${attempt}`, () =>
        store.admitMealRetry({
          ...lease(),
          identity,
          profileVersion: profile.configurationVersion,
          weekCutoff: cutoff,
          rejection: timezoneChanged ? "timezone-changed" : issues.length ? "invalid-schedule" : undefined,
        }),
      )
      if (outcome === "admitted") return { profile, week: { weekStart: original.weekStart, weekEnd }, cutoff }
      if (outcome === "profile-changed") continue
      rejection = outcome
      break
    }
  } catch (error) {
    if (isWorkflowInterruption(error)) throw error
    logRuntime(env, {
      workflow: generationId,
      event: "meal-retry-entry",
      outcome: "failed",
      failureCategory: "transport",
    })
  }
  await settleMealRetryRejection(env, step, store, identity, chatId, rejection)
  return null
}

/** Keeps relative wording anchored to the original command when a retry happens on a later date. */
function retryDateReference(payload: MealPlanningWorkflowParams): string {
  if (!payload.retry) return ""
  const timezone = payload.retry.week.timezone
  const localDate = localDateAt(payload.invokedAtMs, timezone)
  return `Original request local date: ${localDate} (${timezone}). Interpret relative dates in the original request from this local date.\n`
}

/** Publishes one durable, owner-scoped offer for an exhausted initial generation. */
async function offerMealRetry(
  env: Env,
  step: WorkflowStep,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  store: MealPlanningStore,
  week: ResolvedPlanningWeek & { timezone: string },
  cutoff: string | undefined,
  noticeStep: string,
): Promise<boolean> {
  const { chatId, userId, telegramMessageId, telegramUpdateId, requestText, invokedAtMs, retry } = event.payload
  if (!userId) {
    await notify(env, step, chatId, MEAL_RETRY_RESUBMIT_NOTICE, noticeStep)
    return false
  }
  const pinned = retry?.week ?? week
  const deadline = cutoff ?? pinned.weekEnd
  const offer = await stepDo(step, "meal-retry-prepare-offer", async () => ({
    token: crypto.randomUUID(),
    expiresAt: new Date(Math.min(Date.now() + MEAL_RETRY_LIFETIME_MS, Date.parse(deadline))).toISOString(),
  }))
  let armed: Awaited<ReturnType<MealPlanningStore["armMealRetry"]>>
  try {
    armed = await stepDo(step, "meal-retry-arm-offer", () =>
      store.armMealRetry({
        ...offer,
        generationId: event.instanceId,
        request: { chatId, userId, telegramMessageId, telegramUpdateId, requestText, invokedAtMs, week: pinned },
        weekCutoff: deadline,
      }),
    )
  } catch {
    logRuntime(env, {
      workflow: event.instanceId,
      event: "meal-retry-offer",
      outcome: "failed",
      failureCategory: "storage",
    })
    await notify(env, step, chatId, MEAL_RETRY_RESUBMIT_NOTICE, noticeStep)
    return false
  }
  if (armed === "stale") return false
  if (armed === "week-closed") {
    await notify(env, step, chatId, MEAL_RETRY_WEEK_CLOSED, noticeStep)
    return false
  }
  const deliver = async (withButton: boolean) => {
    const status = await store.mealRetryDeliveryStatus(chatId, event.instanceId, offer.token)
    if (status === "stale") return
    const telegram = createTelegramClient(env.TELEGRAM_BOT_TOKEN)
    if (status === "week-closed") await telegram.sendMessage(chatId, MEAL_RETRY_WEEK_CLOSED)
    else if (withButton)
      await telegram.sendMessage(chatId, MEAL_RETRY_OFFER, {
        replyMarkup: {
          inline_keyboard: [[{ text: "Retry", callback_data: `${MEAL_RETRY_CALLBACK_PREFIX}${offer.token}` }]],
        },
      })
    else await telegram.sendMessage(chatId, MEAL_RETRY_RESUBMIT_NOTICE)
  }
  try {
    await step.do(noticeStep, () => deliver(true))
  } catch {
    logRuntime(env, {
      workflow: event.instanceId,
      event: "meal-retry-offer",
      outcome: "failed",
      failureCategory: "delivery",
    })
    await step.do(`${noticeStep}-fallback`, () => deliver(false))
  }
  return true
}

/**
 * Extracts week-scoped facts (inventory changes and schedule exceptions) from
 * the parent's free-text request, merges them into the supplied context, and
 * returns the merged context alongside the extraction call's token usage.
 * Usage is null only when extraction is skipped. Failed attempts with no usage
 * retain an unavailable reported cost so the complete version cost is unknown.
 */
async function extractInitialWeekContext(
  env: Env,
  step: WorkflowStep,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  context: MealPlanContext,
): Promise<{ context: MealPlanContext; usage: LLMUsage | null }> {
  if (!event.payload.requestText?.trim()) return { context, usage: null }
  const result = await stepDo(step, "meal-planning-extract-week-context", async () => {
    let usage: LLMUsage = { ...ZERO_USAGE, reportedCostUsd: null }
    try {
      const provider = createToolProvider(
        env.OPENROUTER_API_KEY,
        MEAL_PLANNER_PROVIDER,
        MEAL_PLANNER_MODEL,
        Number(env.LLM_MAX_RETRIES || "3"),
        { onRequestEvent: (requestEvent) => logProviderRequestEvent(env, event.instanceId, requestEvent) },
      )
      const response = await provider.generate({
        messages: [
          { role: "system", text: `${retryDateReference(event.payload)}${renderWeekContextExtractionPrompt(context)}` },
          { role: "user", text: event.payload.requestText || "/mealplan" },
        ],
        tools: [
          {
            name: "extract_week_context",
            description: "Extract only parent-supplied inventory and calendar facts.",
            input: weekContextExtractionInputSchema,
            output: acceptedOutputSchema,
            privacy: "private",
            batching: "isolated",
            handler: async () => ({ accepted: true as const }),
          },
        ],
        toolChoice: "required",
        reasoning: "disabled",
      })
      usage = {
        inputTokens: response.usage?.inputTokens ?? 0,
        outputTokens: response.usage?.outputTokens ?? 0,
        reportedCostUsd: response.usage?.reportedCostUsd,
      }
      const call = response.toolCalls?.find((candidate) => candidate.name === "extract_week_context")
      const parsed = weekContextExtractionInputSchema.safeParse(stripNullProperties(call?.input))
      if (!parsed.success) {
        logRuntime(env, {
          workflow: event.instanceId,
          event: "meal-planning-context-extraction",
          outcome: "failed",
          failureCategory: "invalid-output",
          details: { phase: "parsed", toolCallPresent: Boolean(call) },
        })
        return { context, usage }
      }
      const inventoryChanges = parsed.data.inventoryChanges
        .map(({ name, status }) => `${normalizeIngredient(name)}:${status}`)
        .join(",")
      const exceptionAdds = parsed.data.exceptionAdds
        .map((exception) => `${exception.kind}:${JSON.stringify(exception.appliesTo ?? {})}`)
        .join(",")
      const extractionDetails: Record<string, string | number | boolean> = {}
      if (transcriptEnabled(env)) {
        extractionDetails.inventoryChanges = inventoryChanges
        extractionDetails.exceptionAdds = exceptionAdds
      }
      if (parsed.data.inventoryChanges.length === 0 && parsed.data.exceptionAdds.length === 0) {
        logRuntime(env, {
          workflow: event.instanceId,
          event: "meal-planning-context-extraction",
          outcome: "succeeded",
          details: {
            applied: false,
            inventoryChangeCount: parsed.data.inventoryChanges.length,
            exceptionAddCount: parsed.data.exceptionAdds.length,
            ...extractionDetails,
          },
        })
        return { context, usage }
      }
      const update = resolveWeekContextUpdate(context, { ...parsed.data, replan: false })
      logRuntime(env, {
        workflow: event.instanceId,
        event: "meal-planning-context-extraction",
        outcome: "succeeded",
        details: {
          applied: true,
          inventoryChangeCount: parsed.data.inventoryChanges.length,
          exceptionAddCount: parsed.data.exceptionAdds.length,
          ...extractionDetails,
        },
      })
      return {
        context: { ...context, weeklyInventory: update.weeklyInventory, weeklyExceptions: update.weeklyExceptions },
        usage,
      }
    } catch (error) {
      logRuntime(env, {
        workflow: event.instanceId,
        event: "meal-planning-context-extraction",
        outcome: "failed",
        failureCategory: error instanceof Error ? error.name : "unknown",
      })
      return { context, usage }
    }
  })
  return result
}

/** Resolves the store binding, failing loudly when the D1 database is not configured. */
function createStore(env: Env): MealPlanningStore {
  if (!env.MEAL_PLANNING_DB) throw new Error("MEAL_PLANNING_DB binding is not configured")
  return createMealPlanningStore(env.MEAL_PLANNING_DB)
}

/** Runs one durable step, casting past the runtime's `Serializable` wrapper to the caller's expected type. */
async function stepDo<T>(step: WorkflowStep, name: string, fn: () => Promise<T>): Promise<T> {
  return (await step.do(name, fn as never)) as unknown as T
}

/**
 * Runs one bounded planning session turn loop (bounded by the 30-min session
 * TTL and the turn cap): a `needs_clarification` handoff blocks on a 15-min
 * force-reply prompt (timeout → canceled/not-applied notice), a `propose_plan`
 * handoff returns the candidate for persistence. `occurrence` is a stable
 * per-session key (`initial` or `revision-<live-loop-iteration>`) that scopes
 * every durable step name so name-memoized replays never reuse another
 * session's steps. Returns the session's accumulated token usage (every turn
 * that actually ran) alongside the outcome.
 */
async function runPlanningSession(
  env: Env,
  step: WorkflowStep,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  options: {
    context: MealPlanContext
    messages: ToolConversationMessage[]
    isRevision: boolean
    /** Retained only for revision patch hydration; never supplied to the model as ids. */
    revisionBaseCandidate?: MealPlanCandidate
    allowWeekContextUpdate?: boolean
    occurrence: string
  },
): Promise<{ outcome: PlanningOutcome; usage: LLMUsage; decisionsCostUsd: number | null }> {
  const notifyPrefix = `meal-planning-notify-${options.occurrence}`
  const sessionDeadline = await stepDo(
    step,
    `meal-planning-session-deadline-${options.occurrence}`,
    async () => Date.now() + MEAL_PLANNING_TTL_MS,
  )
  let usage: LLMUsage = { inputTokens: 0, outputTokens: 0 }
  let hasUsage = false
  let decisionsCostUsd: number | null = 0
  for (let turn = 0; turn < MEAL_MAX_SESSION_TURNS; turn++) {
    if (
      await stepDo(
        step,
        `meal-planning-session-expired-${options.occurrence}-${turn}`,
        async () => Date.now() > sessionDeadline,
      )
    ) {
      await notify(env, step, event.payload.chatId, MEAL_AGENT_UNAVAILABLE, `${notifyPrefix}-session-deadline`)
      return { outcome: { kind: "abandoned" }, usage, decisionsCostUsd }
    }
    const session = await stepDo(step, `meal-planning-agent-session-${options.occurrence}-${turn}`, async () => {
      try {
        const provider = createToolProvider(
          env.OPENROUTER_API_KEY,
          MEAL_PLANNER_PROVIDER,
          MEAL_PLANNER_MODEL,
          Number(env.LLM_MAX_RETRIES || "3"),
          { onRequestEvent: (requestEvent) => logProviderRequestEvent(env, event.instanceId, requestEvent) },
        )
        const easyBuyClassifier = createEasyBuyClassifier(
          createOpenRouterDecisionsClient(env.OPENROUTER_API_KEY, undefined, {
            onRequestEvent: (requestEvent) => logProviderRequestEvent(env, event.instanceId, requestEvent),
          }),
        )
        return await runMealPlanningAgentSession(provider, options.messages, {
          context: options.context,
          revisionBaseCandidate: options.revisionBaseCandidate,
          allowWeekContextUpdate: options.allowWeekContextUpdate,
          easyBuyClassifier,
          onPolicyVerification: (batch, policyOrdinal, diagnostic) =>
            logPolicyVerification(env, event.instanceId, batch, policyOrdinal, diagnostic, options.occurrence, turn),
          onProviderTurnStart: (turn, messages) => logAgentTurnStart(env, event.instanceId, turn, messages),
          onProviderTurn: (turn, messages, durationMs) =>
            logAgentTurn(env, event.instanceId, turn, messages, durationMs),
          onProviderTurnFailure: (turn, durationMs, error) =>
            logAgentTurnFailure(env, event.instanceId, turn, durationMs, error),
        })
      } catch (_error) {
        // Upstream provider failure becomes an intelligible notice, not a crashed instance.
        logRuntime(env, {
          workflow: event.instanceId,
          event: "meal-planning-agent-session",
          outcome: "failed",
          failureCategory: "provider-error",
        })
        return null
      }
    })
    if (session === null) {
      await notify(env, step, event.payload.chatId, MEAL_AGENT_UNAVAILABLE, `${notifyPrefix}-session-exception`)
      return { outcome: { kind: "abandoned" }, usage, decisionsCostUsd }
    }
    usage = addUsage(usage, session.usage, hasUsage)
    hasUsage = true
    decisionsCostUsd =
      decisionsCostUsd === null || session.decisionUsage.costUsd === null
        ? null
        : decisionsCostUsd + session.decisionUsage.costUsd
    options.messages = session.messages
    if (session.decisionUsage.inputTokens || session.decisionUsage.costUsd)
      logRuntime(env, {
        workflow: event.instanceId,
        event: "meal-planning-semantic-classification",
        outcome: "succeeded",
        details: {
          inputTokens: session.decisionUsage.inputTokens,
          outputTokens: session.decisionUsage.outputTokens,
          ...(session.decisionUsage.costUsd !== null ? { costUsd: session.decisionUsage.costUsd } : {}),
          costAvailable: session.decisionUsage.costUsd !== null,
        },
      })
    logAgentSession(env, event.instanceId, session)
    if (!session.completed || !session.terminal) {
      const reason = session.failureReason ?? "missing-terminal"
      const noticeStep = `${notifyPrefix}-session-incomplete-${reason}`
      const exhausted =
        reason === "provider-turn-limit" || reason === "tool-call-limit" || reason === "missing-required-handoff"
      if (!options.isRevision && exhausted)
        return { outcome: { kind: "exhausted", noticeStep }, usage, decisionsCostUsd }
      const message = exhausted ? MEAL_REVISION_ATTEMPTS_EXHAUSTED : MEAL_PLANNING_INCOMPLETE
      await notify(env, step, event.payload.chatId, message, noticeStep)
      return { outcome: { kind: "abandoned" }, usage, decisionsCostUsd }
    }
    const terminal = session.terminal
    if (terminal.kind === "needs_clarification") {
      const reply = await promptForClarification(env, step, event, options.occurrence, turn, terminal.message)
      if (!reply) {
        await notify(
          env,
          step,
          event.payload.chatId,
          options.isRevision ? MEAL_FEEDBACK_NOT_APPLIED : MEAL_PLANNING_CANCELED,
          `${notifyPrefix}-clarification-timeout`,
        )
        return { outcome: { kind: "abandoned" }, usage, decisionsCostUsd }
      }
      options.messages.push({ role: "user", text: reply })
      continue
    }
    if (terminal.kind === "update_week_context")
      return { outcome: { kind: "week_context_updated", update: terminal.update }, usage, decisionsCostUsd }
    return { outcome: { kind: "proposed", propose: terminal }, usage, decisionsCostUsd }
  }
  const noticeStep = `${notifyPrefix}-session-exhausted`
  if (!options.isRevision) return { outcome: { kind: "exhausted", noticeStep }, usage, decisionsCostUsd }
  await notify(env, step, event.payload.chatId, MEAL_REVISION_ATTEMPTS_EXHAUSTED, noticeStep)
  return { outcome: { kind: "abandoned" }, usage, decisionsCostUsd }
}

/** Sends a force-reply clarification prompt and returns only the matching free-text reply (or null on timeout). */
async function promptForClarification(
  env: Env,
  step: WorkflowStep,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  occurrence: string,
  turn: number,
  message: string,
): Promise<string | null> {
  const chatId = event.payload.chatId
  // The interaction id is minted inside the cached send step and returned, so a
  // replayed workflow reuses the same id for registration and reply matching.
  const sent = await step.do(`meal-planning-clarify-notify-${occurrence}-${turn}`, async () => {
    const interactionId = crypto.randomUUID()
    const sentMessage = await createTelegramClient(env.TELEGRAM_BOT_TOKEN).sendMessage(chatId, message, {
      replyMarkup: { force_reply: true },
    })
    return { interactionId, messageId: sentMessage.messageId }
  })
  await step.do(`meal-planning-clarify-register-${occurrence}-${turn}`, async () => {
    const router = createInteractionRouter(env.INTERACTION_ROUTER, chatId)
    await router.register({
      interactionId: sent.interactionId,
      version: 0,
      workflowId: event.instanceId,
      kind: INTERACTION_KIND.MEAL_CLARIFICATION,
      botMessageId: sent.messageId,
      expiresAt: Date.now() + MEAL_CLARIFICATION_TTL_MS,
      interactionGroup: MEAL_PLANNING_GROUP,
    } satisfies InteractionRegistration)
  })
  const deadline = await stepDo(
    step,
    `meal-planning-clarify-deadline-${occurrence}-${turn}`,
    async () => Date.now() + MEAL_CLARIFICATION_TTL_MS,
  )
  let attempt = 0
  for (;;) {
    const remaining = await stepDo(
      step,
      `meal-planning-clarify-remaining-${occurrence}-${turn}-${attempt}`,
      async () => deadline - Date.now(),
    )
    if (remaining <= 0) return null
    const response = await waitForWorkflowEvent<MealPlanningLiveEvent>(
      step,
      `meal-planning-clarify-wait-${occurrence}-${turn}-${attempt}`,
      {
        type: "telegram-reply",
        timeout: `${Math.max(1, Math.ceil(remaining / MILLISECONDS_PER_SECOND))} seconds` as never,
      },
    )
    if (response.type === "timeout") return null
    const payload = response.payload
    if (payload?.interactionId === sent.interactionId && payload.text) return payload.text
    // A foreign event for a different interaction: discard and keep waiting with the remaining time.
    attempt += 1
    logRuntime(env, {
      workflow: event.instanceId,
      event: "meal-planning-clarification-wait",
      outcome: "ignored",
      failureCategory: "foreign-interaction",
    })
  }
}

/** Builds the same-origin Mini App launch URL from its configured public HTTPS origin. */
export function miniAppLaunchUrl(origin: string | undefined): string | null {
  if (!origin?.trim()) return null
  try {
    const configured = new URL(origin)
    if (configured.protocol !== "https:" || configured.username || configured.password) return null
    return new URL("/mini-app", configured.origin).toString()
  } catch {
    return null
  }
}

/** Sends the rendered plan message with feedback and, when configured, Mini App review buttons. `occurrence` is a stable per-message key (`initial` or `revision-<live-loop-iteration>`). */
async function sendPlanAndRegister(
  env: Env,
  step: WorkflowStep,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  _profile: StoredMealProfile,
  plan: MealPlanRecord,
  version: MealPlanVersionRecord,
  generation: number,
  occurrence: string,
): Promise<void> {
  const chatId = event.payload.chatId
  // Every plan message (initial and each revision) reports the cumulative
  // usage across this plan's recorded versions, mirroring how the LinkedIn
  // draft flow reports running totals.
  const costLine = await stepDo(step, `meal-planning-plan-cost-${occurrence}`, async () => {
    if (!version.usage || !env.MEAL_PLANNING_DB) return ""
    const usageTotal = await createMealPlanningStore(env.MEAL_PLANNING_DB).sumPlanUsage(plan.planId)
    if (!usageTotal) return ""
    const cost = computeVersionCost(usageTotal.byModel)
    return formatCostLine(cost, { preserveHistoricalPricing: true })
  })
  const message = `${renderPlanLaunchMessage(plan)}${costLine}`
  const reviewUrl = miniAppLaunchUrl(env.MINI_APP_ORIGIN)
  // The Mini App link is shown only after its server-owned private-chat scope
  // has been persisted. Its authorization is still rechecked from signed
  // Telegram initData at session creation; the button contains no identity.
  const miniAppUrl = await step.do(`meal-planning-register-mini-app-context-${occurrence}`, async () => {
    const telegramUserId = env.TELEGRAM_ALLOWED_USER_ID?.trim()
    if (!reviewUrl || !telegramUserId || !env.MEAL_PLANNING_DB) return null
    try {
      await createMealPlanningStore(env.MEAL_PLANNING_DB).upsertMiniAppReviewContext({
        telegramUserId,
        chatId,
        planId: plan.planId,
        weekEnd: plan.weekEnd,
      })
      return reviewUrl
    } catch {
      // Review is additive: never present a link that lacks its durable scope,
      // while retaining the established Telegram feedback path for this plan.
      logRuntime(env, {
        workflow: event.instanceId,
        event: "meal-planning-mini-app-context",
        outcome: "failed",
        failureCategory: "store-error",
      })
      return null
    }
  })
  // The callback token and interaction id are minted inside the cached send step
  // and returned, so a replayed workflow registers the credentials the parent
  // actually sees on the (cached) plan message instead of a fresh pair.
  const sent = await step.do(`meal-planning-send-plan-${occurrence}`, async () => {
    const callbackToken = crypto.randomUUID()
    const interactionId = crypto.randomUUID()
    const acceptToken = version.version > 1 ? crypto.randomUUID() : undefined
    const acceptId = acceptToken ? crypto.randomUUID() : undefined
    const buttons: Array<Record<string, unknown>> = [{ text: "Give feedback", callback_data: callbackToken }]
    if (acceptToken) buttons.push({ text: "Accept plan", callback_data: acceptToken })
    if (miniAppUrl) buttons.push({ text: "Review this week's plan", web_app: { url: miniAppUrl } })
    const sentMessage = await createTelegramClient(env.TELEGRAM_BOT_TOKEN).sendMessage(chatId, message, {
      replyMarkup: { inline_keyboard: [buttons] },
    })
    return {
      interactionId,
      callbackToken,
      acceptId,
      acceptToken,
      messageId: sentMessage.messageId,
    }
  })
  await step.do(`meal-planning-register-feedback-${occurrence}`, async () => {
    const router = createInteractionRouter(env.INTERACTION_ROUTER, chatId)
    await router.register({
      interactionId: sent.interactionId,
      version: version.version,
      workflowId: plan.instanceId,
      edit: {},
      kind: INTERACTION_KIND.MEAL_FEEDBACK,
      callbackToken: sent.callbackToken,
      botMessageId: sent.messageId,
      expiresAt: Date.parse(plan.weekEnd),
      interactionGroup: MEAL_PLANNING_GROUP,
      generation,
    } satisfies InteractionRegistration)
    if (sent.acceptId && sent.acceptToken) {
      await router.register({
        interactionId: sent.acceptId,
        version: version.version,
        workflowId: plan.instanceId,
        edit: {},
        kind: INTERACTION_KIND.MEAL_VERSION_ACCEPT,
        callbackToken: sent.acceptToken,
        botMessageId: sent.messageId,
        expiresAt: Date.parse(plan.weekEnd),
        interactionGroup: MEAL_PLANNING_GROUP,
        generation,
      } satisfies InteractionRegistration)
    }
  })
}

/** Handles one feedback submission in a fresh run; saved plans have no background wait. */
export async function runMealPlanningEditWorkflow(
  env: Env,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  step: WorkflowStep,
): Promise<void> {
  const edit = event.payload.edit
  if (!edit || edit.userId !== env.TELEGRAM_ALLOWED_USER_ID) return
  const store = createStore(env)
  const chatId = event.payload.chatId
  const payload = edit.feedback
  if (payload.source === "mini-app") {
    if (!payload.feedbackBatchId) return
    const batch = await stepDo(step, "meal-edit-load-batch-owner", () =>
      store.feedbackBatch(payload.feedbackBatchId as string),
    )
    if (!batch || batch.chatId !== chatId || batch.workflowInstanceId !== edit.planInstanceId) return
  }
  const iteration = 0
  const router = createInteractionRouter(env.INTERACTION_ROUTER, chatId)
  const resourceId = `meal:${edit.planInstanceId}`
  const claimed = await step.do("meal-edit-claim", () => router.claimEdit(resourceId, event.instanceId, "meal"))
  if (!claimed.ok) {
    if (payload.source === "mini-app" && payload.feedbackBatchId) {
      const batch = await stepDo(step, "meal-edit-busy-claim-batch", () =>
        store.claimFeedbackBatchForWorkflow(
          payload.feedbackBatchId as string,
          edit.planInstanceId,
          new Date().toISOString(),
        ),
      )
      if (batch) await failMiniAppBatch(env, step, store, chatId, batch.batchId, iteration)
      else await notifyMiniAppBatchTerminal(env, step, store, chatId, payload.feedbackBatchId, iteration)
      return
    }
    await notify(env, step, chatId, MEAL_PLAN_GENERATING, "meal-edit-busy")
    return
  }
  let interrupted = false
  try {
    const initial = await stepDo(step, "meal-edit-validate-plan", () => store.activePlan(chatId))
    const valid = await step.do("meal-edit-validate-deadline", async () =>
      Boolean(initial && Date.parse(initial.plan.weekEnd) > Date.now()),
    )
    if (!initial || !valid || initial.plan.instanceId !== edit.planInstanceId) {
      if (payload.source === "mini-app" && payload.feedbackBatchId) {
        const batch = await stepDo(step, "meal-edit-expired-claim-batch", () =>
          store.claimFeedbackBatchForWorkflow(
            payload.feedbackBatchId as string,
            edit.planInstanceId,
            new Date().toISOString(),
          ),
        )
        if (batch)
          await stepDo(step, "meal-edit-expired-stale-batch", () =>
            store.markFeedbackBatchStale(batch.batchId, new Date().toISOString()),
          )
        await notifyMiniAppBatchTerminal(env, step, store, chatId, payload.feedbackBatchId, iteration)
        return
      }
      await notify(env, step, chatId, MEAL_STALE_PLAN, "meal-edit-expired")
      return
    }
    const profile = await stepDo(step, "meal-edit-load-profile", () => store.loadOrCreateProfile(chatId))
    const generation = profile.interactionGeneration
    const kind = payload?.interactionKind
    const active = await stepDo(step, `meal-planning-read-active-${iteration}`, () => store.activePlan(chatId))
    if (kind === INTERACTION_KIND.MEAL_VERSION_ACCEPT || kind === INTERACTION_KIND.MEAL_VERSION_REJECT) {
      if (!active || edit.planInstanceId !== active.plan.instanceId) {
        await notify(env, step, chatId, MEAL_STALE_PLAN, `meal-planning-version-decision-stale-${iteration}`)
        return
      }
      const accepted = await stepDo(step, `meal-planning-version-decision-${iteration}`, () =>
        store.decidePlanVersion({
          chatId,
          planId: active.plan.planId,
          version: payload.version ?? active.plan.currentVersion,
          action: kind === INTERACTION_KIND.MEAL_VERSION_ACCEPT ? "accept" : "reject",
        }),
      )
      if (accepted) {
        await notify(
          env,
          step,
          chatId,
          kind === INTERACTION_KIND.MEAL_VERSION_ACCEPT
            ? "This plan version is accepted."
            : "This plan version was rejected.",
          `meal-planning-version-decision-notify-${iteration}`,
        )
      } else {
        await notify(env, step, chatId, MEAL_STALE_PLAN, `meal-planning-version-decision-stale-${iteration}`)
      }
      return
    }
    if (kind === INTERACTION_KIND.MEAL_FEEDBACK) {
      if (!active) return
      if (edit.planInstanceId !== active.plan.instanceId) {
        await notify(env, step, chatId, MEAL_STALE_PLAN, `meal-planning-notify-live-${iteration}-stale-plan`)
        return
      }
      if (payload.version !== undefined && payload.version < active.plan.currentVersion) {
        await notify(env, step, chatId, MEAL_STALE_PLAN, `meal-planning-notify-live-${iteration}-stale-plan`)
        return
      }
      if (await stepDo(step, `meal-planning-read-generation-${iteration}`, () => store.activePlanGeneration(chatId))) {
        await notify(env, step, chatId, MEAL_PLAN_GENERATING, `meal-planning-notify-generating-${iteration}`)
        return
      }
      await promptForFeedbackReply(env, step, event, active.plan, generation, iteration)
      return
    }
    if (kind === INTERACTION_KIND.MEAL_FEEDBACK_REPLY || kind === INTERACTION_KIND.MEAL_FEEDBACK_SUBMISSION) {
      const active = await stepDo(step, `meal-planning-read-active-${iteration}`, () => store.activePlan(chatId))
      if (!active) return
      if (edit.planInstanceId !== active.plan.instanceId) {
        await notify(env, step, chatId, MEAL_STALE_PLAN, `meal-planning-notify-live-${iteration}-stale-reply`)
        return
      }
      if (payload?.version !== undefined && payload.version < active.plan.currentVersion) {
        await notify(env, step, chatId, MEAL_STALE_PLAN, `meal-planning-notify-live-${iteration}-stale-reply`)
        return
      }
      const generationActive = await stepDo(step, `meal-planning-read-generation-${iteration}`, () =>
        store.activePlanGeneration(chatId),
      )
      if (generationActive) {
        if (payload?.source === "mini-app" && payload.feedbackBatchId && Number.isSafeInteger(payload.baseVersion)) {
          const claimed = await stepDo(step, `meal-planning-claim-mini-app-batch-${iteration}`, () =>
            store.claimFeedbackBatchForWorkflow(
              payload.feedbackBatchId as string,
              edit.planInstanceId,
              new Date().toISOString(),
            ),
          )
          if (claimed) {
            await stepDo(step, `meal-planning-stale-mini-app-batch-${iteration}`, () =>
              store.markFeedbackBatchStale(claimed.batchId, new Date().toISOString()),
            )
          }
          await notifyMiniAppBatchTerminal(env, step, store, chatId, payload.feedbackBatchId, iteration)
        } else {
          await notify(env, step, chatId, MEAL_PLAN_GENERATING, `meal-planning-notify-generating-${iteration}`)
        }
        return
      }
      let feedbackBatch: FeedbackBatchRecord | undefined
      if (payload?.source === "mini-app") {
        if (!payload.feedbackBatchId || !Number.isSafeInteger(payload.baseVersion)) return
        const claimed = await stepDo(step, `meal-planning-claim-mini-app-batch-${iteration}`, () =>
          store.claimFeedbackBatchForWorkflow(
            payload.feedbackBatchId as string,
            edit.planInstanceId,
            new Date().toISOString(),
          ),
        )
        if (!claimed) {
          await notifyMiniAppBatchTerminal(env, step, store, chatId, payload.feedbackBatchId, iteration)
          return
        }
        feedbackBatch = claimed
      }
      const submission = feedbackBatch ? { items: feedbackBatch.items } : submissionFromPayload(payload)
      if (!submission) return
      try {
        const rejectedMealIds = explicitRejectedMealIds(submission.items, [
          ...active.version.provisionalMealDefinitions,
          ...(profile.profile.mealDefinitions ?? []),
        ])
        if (rejectedMealIds.length) {
          const recorded = await stepDo(step, `meal-planning-reject-feedback-dishes-${iteration}`, () =>
            store.rejectPlanDishes({
              chatId,
              planId: active.plan.planId,
              version: active.plan.currentVersion,
              mealIds: rejectedMealIds,
            }),
          )
          if (!recorded) {
            if (feedbackBatch) await failMiniAppBatch(env, step, store, chatId, feedbackBatch.batchId, iteration)
            else await notify(env, step, chatId, MEAL_STALE_PLAN, `meal-planning-reject-feedback-stale-${iteration}`)
            return
          }
        }
        await runRevision(env, step, event, store, profile, active, submission, iteration, false, feedbackBatch)
      } catch (error) {
        if (isWorkflowInterruption(error)) throw error
        if (feedbackBatch) await failMiniAppBatch(env, step, store, chatId, feedbackBatch.batchId, iteration)
        else await notify(env, step, chatId, MEAL_FEEDBACK_NOT_APPLIED, "meal-edit-failed")
      }
      return
    }
    logRuntime(env, {
      workflow: event.instanceId,
      event: "meal-planning-live-event",
      outcome: "ignored",
      failureCategory: "unrecognized-interaction-kind",
      details: { interactionKind: kind ?? "missing" },
    })
  } catch (error) {
    interrupted = isWorkflowInterruption(error)
    throw error
  } finally {
    if (!interrupted) await step.do("meal-edit-release", () => router.releaseEdit(resourceId, event.instanceId))
  }
}

/** Notify mini app batch terminal. */
async function notifyMiniAppBatchTerminal(
  env: Env,
  step: WorkflowStep,
  store: MealPlanningStore,
  chatId: string,
  batchId: string,
  iteration: number,
): Promise<void> {
  const batch = await stepDo(step, `meal-planning-read-mini-app-batch-${iteration}`, () => store.feedbackBatch(batchId))
  if (batch?.status !== "stale") return
  const claimed = await stepDo(step, `meal-planning-notify-mini-app-stale-claim-${iteration}`, () =>
    store.claimFeedbackBatchFailureNotification(batchId, new Date().toISOString()),
  )
  if (claimed) await notify(env, step, chatId, MEAL_STALE_PLAN, `meal-planning-notify-mini-app-stale-${iteration}`)
}

/** Fail mini app batch. */
async function failMiniAppBatch(
  env: Env,
  step: WorkflowStep,
  store: MealPlanningStore,
  chatId: string,
  batchId: string,
  iteration: number,
): Promise<void> {
  await stepDo(step, `meal-planning-fail-mini-app-batch-${iteration}`, () =>
    store.markFeedbackBatchFailed(batchId, "workflow", new Date().toISOString()),
  )
  const claimed = await stepDo(step, `meal-planning-notify-mini-app-failure-claim-${iteration}`, () =>
    store.claimFeedbackBatchFailureNotification(batchId, new Date().toISOString()),
  )
  if (claimed)
    await notify(env, step, chatId, MEAL_FEEDBACK_NOT_APPLIED, `meal-planning-notify-mini-app-failure-${iteration}`)
}

/** Builds the canonical submission payload from a live-loop event, or null when it carries nothing. */
function submissionFromPayload(payload: MealPlanningLiveEvent | undefined): Submission | null {
  if (!payload) return null
  if (payload.items?.length)
    return {
      items: payload.items.map((item) =>
        item.target?.kind === "cell" ? { ...item, scope: { day: item.target.day, slot: item.target.slot } } : item,
      ),
    }
  if (!payload.text) return null
  const source = payload.source === "telegram-reply" ? "telegram-reply" : "telegram-text"
  return coerceSubmission(payload.text, source, payload.messageId ?? 0)
}

/** Runs one feedback-driven revision: session → no-change gate → CAS promotion → new plan message. Returns the new plan-message generation on success, null otherwise. `priorUsage`/`priorDecisionsCostUsd` carry usage across the context-update recursion so a promoted version records every session in the round. */
async function runRevision(
  env: Env,
  step: WorkflowStep,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  store: MealPlanningStore,
  profile: StoredMealProfile,
  active: ActivePlanRecord,
  submission: Submission,
  iteration: number,
  contextAlreadyUpdated = false,
  feedbackBatch?: FeedbackBatchRecord,
  priorUsage: LLMUsage = ZERO_USAGE,
  priorDecisionsCostUsd: number | null = 0,
): Promise<number | null> {
  const occurrence = `revision-${iteration}${contextAlreadyUpdated ? "-after-context" : ""}`
  const notifyPrefix = `meal-planning-notify-${occurrence}`
  // The calendar update itself is already persisted.  Its original message is
  // still useful context for the follow-up replan, but it must not become a
  // normal cell-scope requirement: the deterministic removal of a closed day
  // is the requested change.
  // A Mini App batch is always plan feedback, even when the planner first
  // applies a week-context fact (for example, an item going out of season).
  // Keep those authoritative items in the follow-up evaluation so the
  // requested cells cannot be silently dropped after the context update.
  // Scoped and concrete plan-wide Telegram requests retain their authority;
  // context-only facts are retired after applying their inventory or calendar update.
  // Keep the plan's captured slot shape and established catalog. Current
  // dietary/profile rules below still apply when the next revision is evaluated.
  const planProfile: StoredMealProfile = {
    ...profile,
    profile: { ...profile.profile, mealDefinitions: active.plan.establishedMealDefinitions },
  }
  const revisionRepairableCells = findRevisionRepairableCells(active.version.candidate, planProfile.profile)
  const revisionBaseCandidate = withoutIneligibleCells(active.version.candidate, active.plan, planProfile)
  const feedbackReference = {
    recentPlan: revisionBaseCandidate.grid,
    feedbackReferencePlan: active.version.candidate.grid,
    schedule: active.plan.schedule,
  }
  const feedbackItems =
    contextAlreadyUpdated && !feedbackBatch
      ? applicablePlanFeedback(submission.items, feedbackReference)
      : submission.items
  const priorWeek = await stepDo(step, `meal-planning-read-prior-week-${occurrence}`, () =>
    store.latestPlanForWeek(
      event.payload.chatId,
      previousPlanningWeekStart(active.plan.weekStart, active.plan.timezone),
    ),
  )
  const context: MealPlanContext = {
    schedule: active.plan.schedule,
    profile: planProfile.profile,
    customPolicies: profile.customPolicies,
    weeklyInventory: active.plan.weeklyInventory,
    weeklyExceptions: active.plan.weeklyExceptions,
    recentPlan: revisionBaseCandidate.grid,
    recentPolicySnapshot: active.version.evaluation.policySnapshot,
    feedbackReferencePlan: active.version.candidate.grid,
    feedbackReferenceEasyBuys: active.version.candidate.easyBuys,
    priorWeekPlan: priorWeek?.version.candidate.grid ?? null,
    request: { kind: "revision", text: feedbackItems.map((item) => item.text).join(" ") },
    feedbackItems,
    revisionRepairableCells,
    provisionalMealDefinitions: active.version.provisionalMealDefinitions,
  }
  const messages: ToolConversationMessage[] = [
    {
      role: "user",
      text: `${renderPlanningTimeContext(new Date(), active.plan.timezone, active.plan.weekStart, active.plan.weekEnd)}\nRevision feedback:\n${renderRevisionFeedback(feedbackItems)}${contextAlreadyUpdated ? `\nWeek-context updates from this message are already applied. ${feedbackItems.length ? `Carry out the requested replan: ${feedbackItems.map((item) => item.text).join(" ")}` : "Reconcile the grid with the updated schedule and inventory."}` : ""}\n\n${renderHouseholdContext(context)}`,
    },
  ]
  const planning = await runPlanningSession(env, step, event, {
    context,
    messages,
    isRevision: true,
    revisionBaseCandidate,
    allowWeekContextUpdate: !contextAlreadyUpdated,
    occurrence,
  })
  const outcome = planning.outcome
  const hasPriorUsage =
    priorUsage.inputTokens > 0 || priorUsage.outputTokens > 0 || priorUsage.reportedCostUsd !== undefined
  const roundUsage = addUsage(priorUsage, planning.usage, hasPriorUsage)
  const roundDecisionsCostUsd =
    priorDecisionsCostUsd === null || planning.decisionsCostUsd === null
      ? null
      : priorDecisionsCostUsd + planning.decisionsCostUsd
  if (outcome.kind === "week_context_updated") {
    const updatedContext = outcome.update
    const persisted = await stepDo(step, `meal-planning-update-week-context-${occurrence}`, () =>
      store.updateWeeklyContext({
        planId: active.plan.planId,
        chatId: event.payload.chatId,
        baseVersion: active.plan.currentVersion,
        expectedWeekContext: active.plan,
        weeklyInventory: updatedContext.weeklyInventory,
        weeklyExceptions: updatedContext.weeklyExceptions,
      }),
    )
    if (!persisted.ok) {
      if (feedbackBatch) {
        await stepDo(step, `meal-planning-stale-mini-app-batch-${occurrence}`, () =>
          store.markFeedbackBatchStale(feedbackBatch.batchId, new Date().toISOString()),
        )
        await notifyMiniAppBatchTerminal(env, step, store, event.payload.chatId, feedbackBatch.batchId, iteration)
      } else {
        await notify(env, step, event.payload.chatId, MEAL_STALE_PLAN, `${notifyPrefix}-stale-context`)
      }
      return null
    }
    // Standalone Telegram context facts may intentionally stop after the
    // context update. Mini App submissions and concrete Telegram plan requests
    // still require a revision even when the model marks the context update
    // itself as replan:false.
    const updatedRevisionBase = withoutIneligibleCells(
      active.version.candidate,
      {
        ...active.plan,
        weeklyInventory: updatedContext.weeklyInventory,
        weeklyExceptions: updatedContext.weeklyExceptions,
      },
      profile,
    )
    const updatedFeedbackContext = { ...context, recentPlan: updatedRevisionBase.grid }
    const feedbackRequiresRevision =
      Boolean(feedbackBatch) ||
      submission.items.some((item) => item.scope || isConcretePlanFeedback(item, updatedFeedbackContext))
    if (!updatedContext.replan && !feedbackRequiresRevision) {
      if (feedbackBatch)
        await stepDo(step, `meal-planning-consume-mini-app-batch-${occurrence}`, () =>
          store.markFeedbackBatchConsumed(feedbackBatch.batchId, new Date().toISOString()),
        )
      await notify(
        env,
        step,
        event.payload.chatId,
        "Updated this week's meal-planning context.",
        `${notifyPrefix}-context-updated`,
      )
      return null
    }
    return runRevision(
      env,
      step,
      event,
      store,
      profile,
      {
        ...active,
        plan: {
          ...active.plan,
          weeklyInventory: updatedContext.weeklyInventory,
          weeklyExceptions: updatedContext.weeklyExceptions,
        },
      },
      submission,
      iteration,
      true,
      feedbackBatch,
      roundUsage,
      roundDecisionsCostUsd,
    )
  }
  if (outcome.kind !== "proposed") {
    if (feedbackBatch) await failMiniAppBatch(env, step, store, event.payload.chatId, feedbackBatch.batchId, iteration)
    return null
  }
  const propose = outcome.propose
  // A replan that closes a school day is materially different from the active
  // version even when no remaining-day cell needs changing.
  if (isNoChangeCandidate(propose.candidate, active.version.candidate)) {
    if (feedbackBatch)
      await stepDo(step, `meal-planning-consume-mini-app-batch-${occurrence}`, () =>
        store.markFeedbackBatchConsumed(feedbackBatch.batchId, new Date().toISOString()),
      )
    await notify(env, step, event.payload.chatId, MEAL_NO_CHANGES, `${notifyPrefix}-no-change`)
    return null
  }
  const enriched = await stepDo(step, `meal-planning-video-enrich-${occurrence}`, () =>
    enrichLunchVideos(env, propose.candidate),
  )
  const result = await stepDo(step, `meal-planning-promote-${occurrence}`, () =>
    promoteRevisionWithRecovery(store, {
      planId: active.plan.planId,
      chatId: event.payload.chatId,
      baseVersion: active.plan.currentVersion,
      expectedWeekContext: active.plan,
      profileConfigurationVersion: profile.configurationVersion,
      candidate: enriched.candidate,
      video: enriched.video,
      evaluation: propose.evaluation,
      provisionalMealDefinitions: propose.provisionalMealDefinitions,
      usage: makeVersionUsage(roundUsage, roundDecisionsCostUsd),
      allowNewFoodsSnapshot: profile.profile.allowNewFoods,
      recurringHalfDaysSnapshot: context.schedule.halfDays ?? [],
      inventory: {
        weeklyInventory: propose.weeklyInventory,
        weeklyExceptions: propose.weeklyExceptions,
      },
      feedbackBatch: {
        batchId: feedbackBatch?.batchId ?? `${event.instanceId}:${occurrence}`,
        items: submission.items,
        consumeExisting: Boolean(feedbackBatch),
      },
    }),
  )
  if (!result.ok) {
    if (feedbackBatch) {
      await stepDo(step, `meal-planning-stale-mini-app-batch-${occurrence}`, () =>
        store.markFeedbackBatchStale(feedbackBatch.batchId, new Date().toISOString()),
      )
      await notifyMiniAppBatchTerminal(env, step, store, event.payload.chatId, feedbackBatch.batchId, iteration)
    }
    logRuntime(env, {
      workflow: event.instanceId,
      event: "meal-plan-promotion",
      outcome: "failed",
      failureCategory: result.reason,
    })
    if (!feedbackBatch) await notify(env, step, event.payload.chatId, MEAL_STALE_PLAN, `${notifyPrefix}-stale-plan`)
    return null
  }
  const updated = await stepDo(step, `meal-planning-read-updated-${occurrence}`, () =>
    store.activePlan(event.payload.chatId),
  )
  if (!updated) return null
  await sendPlanAndRegister(env, step, event, profile, updated.plan, result.version, result.generation, occurrence)
  return result.generation
}

/** Restores a committed revision when its D1 response or durable step checkpoint was lost. */
async function promoteRevisionWithRecovery(
  store: MealPlanningStore,
  input: PromotePlanVersionInput,
): Promise<PromotePlanVersionResult> {
  /** Only this operation's still-current, identical revision can be recovered. */
  async function committedRevision(): Promise<PromotePlanVersionResult | null> {
    if (!input.feedbackBatch?.batchId) return null
    const saved = await store.activePlan(input.chatId)
    if (
      !saved ||
      saved.plan.planId !== input.planId ||
      saved.plan.currentVersion !== input.baseVersion + 1 ||
      saved.version.feedbackBatchId !== input.feedbackBatch.batchId ||
      JSON.stringify(saved.version.candidate) !== JSON.stringify(input.candidate)
    )
      return null
    const profile = await store.loadOrCreateProfile(input.chatId)
    return { ok: true, version: saved.version, generation: profile.interactionGeneration }
  }
  let result: PromotePlanVersionResult
  try {
    result = await store.promotePlanVersion(input)
  } catch (error) {
    if (isWorkflowInterruption(error)) throw error
    const committed = await committedRevision()
    if (committed) return committed
    throw error
  }
  return result.ok ? result : ((await committedRevision()) ?? result)
}

/** Newly ineligible cells are removed deterministically before a revision patch is merged. */
function withoutIneligibleCells(
  candidate: MealPlanCandidate,
  plan: MealPlanRecord,
  profile: StoredMealProfile,
): MealPlanCandidate {
  const excluded = new Set(profile.profile.dietaryExclusions.map(normalizeIngredient))
  const exclusionCleanGrid = Object.fromEntries(
    Object.entries(candidate.grid)
      .map(([day, cells]) => [
        day,
        Object.fromEntries(
          Object.entries(cells).filter(
            ([, cell]) => !cell.items.some((item) => excluded.has(normalizeIngredient(item))),
          ),
        ),
      ])
      .filter(([, cells]) => Object.keys(cells).length),
  )
  return {
    ...candidate,
    grid: projectEligibleGrid(exclusionCleanGrid, {
      schedule: plan.schedule,
      profile: profile.profile,
      customPolicies: profile.customPolicies,
      weeklyInventory: plan.weeklyInventory,
      weeklyExceptions: plan.weeklyExceptions,
      recentPlan: candidate.grid,
      request: { kind: "revision", text: "week context update" },
    }),
  }
}

/** Sends the 15-min force-reply feedback prompt and registers the meal-feedback-reply interaction (live-loop iteration scopes the step names). */
async function promptForFeedbackReply(
  env: Env,
  step: WorkflowStep,
  event: WorkflowEvent<MealPlanningWorkflowParams>,
  plan: MealPlanRecord,
  generation: number,
  iteration: number,
): Promise<void> {
  const chatId = event.payload.chatId
  const sent = await step.do(`meal-planning-feedback-prompt-${iteration}`, () =>
    createTelegramClient(env.TELEGRAM_BOT_TOKEN).sendMessage(chatId, MEAL_OPEN_FEEDBACK_PROMPT, {
      replyMarkup: { force_reply: true },
    }),
  )
  await step.do(`meal-planning-register-feedback-reply-${iteration}`, async () => {
    const router = createInteractionRouter(env.INTERACTION_ROUTER, chatId)
    await router.register({
      interactionId: crypto.randomUUID(),
      version: plan.currentVersion,
      workflowId: plan.instanceId,
      edit: {},
      kind: INTERACTION_KIND.MEAL_FEEDBACK_REPLY,
      botMessageId: sent.messageId,
      expiresAt: Date.now() + MEAL_FEEDBACK_REPLY_TTL_MS,
      interactionGroup: MEAL_PLANNING_GROUP,
      generation,
    } satisfies InteractionRegistration)
  })
}

/** True when a submitted revision candidate changes no grid cell and no easy buy versus the base version. */
function isNoChangeCandidate(submitted: MealPlanCandidate, base: MealPlanCandidate): boolean {
  if (
    submitted.easyBuys.length !== base.easyBuys.length ||
    submitted.easyBuys.some((dish, index) => dish !== base.easyBuys[index])
  )
    return false
  const baseDays = Object.keys(base.grid)
  const submittedDays = Object.keys(submitted.grid)
  if (baseDays.length !== submittedDays.length || baseDays.some((day, index) => day !== submittedDays[index]))
    return false
  for (const day of baseDays) {
    const baseSlots = base.grid[day] ?? {}
    const submittedSlots = submitted.grid[day] ?? {}
    const baseSlotIds = Object.keys(baseSlots)
    const submittedSlotIds = Object.keys(submittedSlots)
    if (
      baseSlotIds.length !== submittedSlotIds.length ||
      baseSlotIds.some((slotId, index) => slotId !== submittedSlotIds[index])
    )
      return false
    for (const slotId of baseSlotIds) {
      const left = baseSlots[slotId]
      const right = submittedSlots[slotId]
      if (!left || !right) return false
      if (
        left.dish !== right.dish ||
        left.vegetarian !== right.vegetarian ||
        left.cookMinutes !== right.cookMinutes ||
        left.priorNightPrep !== right.priorNightPrep ||
        left.items.length !== right.items.length ||
        left.items.some((item, index) => item !== right.items[index])
      )
        return false
    }
  }
  return true
}

/** Transcript enabled. */
export function transcriptEnabled(env: Pick<Env, "LLM_DEBUG_TRANSCRIPT" | "DEPLOYMENT_ENV">): boolean {
  return env.LLM_DEBUG_TRANSCRIPT?.trim().toLowerCase() === "true" && env.DEPLOYMENT_ENV === "development"
}

/** Log agent turn start. */
function logAgentTurnStart(
  env: Env,
  workflow: string,
  turn: number,
  messages: readonly ToolConversationMessage[],
): void {
  logRuntime(env, {
    workflow,
    event: "meal-planning-agent-turn",
    outcome: "started",
    metrics: { turn, messageCount: messages.length },
  })
}

/** Log agent turn. */
function logAgentTurn(
  env: Env,
  workflow: string,
  turn: number,
  messages: readonly ToolConversationMessage[],
  durationMs: number,
): void {
  logRuntime(env, {
    workflow,
    event: "meal-planning-agent-turn",
    outcome: "succeeded",
    durationMs,
    metrics: { turn, messageCount: messages.length },
  })
  if (!transcriptEnabled(env)) return
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      component: "kipp-runtime",
      workflow,
      event: "meal-planning-agent-transcript",
      outcome: "turn-completed",
      details: { warning: "development diagnostic; may contain household data", turn },
      transcript: serializeTranscript(messages),
    }),
  )
}

/** Log agent turn failure. */
function logAgentTurnFailure(env: Env, workflow: string, turn: number, durationMs: number, error: unknown): void {
  logRuntime(env, {
    workflow,
    event: "meal-planning-agent-turn",
    outcome: "failed",
    durationMs,
    failureCategory: error instanceof Error ? error.name : "provider-error",
    metrics: { turn },
  })
}

/** Log provider request event. */
/**
 * Projects a provider request event into the runtime log. Emits only
 * non-payload diagnostics — stop reason, tool names, lengths, and a coarse
 * parse-failure classification — so a protocol failure is diagnosable without
 * attaching household data. Exported for the log-shape test.
 */
export function logProviderRequestEvent(env: Env, workflow: string, requestEvent: ToolProviderRequestEvent): void {
  // Diagnostics that explain a protocol failure without attaching the provider
  // payload: the stop reason (truncation), the tool names involved, and a coarse
  // classification of the JSON parse failure.
  const details: Record<string, string | number | boolean> = { phase: requestEvent.phase }
  if (requestEvent.status !== undefined) details.status = requestEvent.status
  if (requestEvent.finishReason !== undefined) details.finishReason = requestEvent.finishReason
  if (requestEvent.argumentsParseReason !== undefined) details.argumentsParseReason = requestEvent.argumentsParseReason
  if (requestEvent.toolCallNames?.length) details.toolCallNames = requestEvent.toolCallNames.join(",")
  logRuntime(env, {
    workflow,
    event: "meal-planning-provider-request",
    outcome: requestEvent.phase === "failed" ? "failed" : requestEvent.phase === "parsed" ? "succeeded" : "started",
    durationMs: requestEvent.durationMs,
    ...(requestEvent.failureCategory ? { failureCategory: requestEvent.failureCategory } : {}),
    details,
    metrics: {
      ...(requestEvent.toolCallCount === undefined ? {} : { toolCallCount: requestEvent.toolCallCount }),
      ...(requestEvent.inputTokens === undefined ? {} : { inputTokens: requestEvent.inputTokens }),
      ...(requestEvent.outputTokens === undefined ? {} : { outputTokens: requestEvent.outputTokens }),
      ...(requestEvent.reasoningTokens === undefined ? {} : { reasoningTokens: requestEvent.reasoningTokens }),
      ...(requestEvent.messageCharacters === undefined ? {} : { messageCharacters: requestEvent.messageCharacters }),
      ...(requestEvent.toolSchemaCharacters === undefined
        ? {}
        : { toolSchemaCharacters: requestEvent.toolSchemaCharacters }),
      ...(requestEvent.requestBodyCharacters === undefined
        ? {}
        : { requestBodyCharacters: requestEvent.requestBodyCharacters }),
      ...(requestEvent.choicesCount === undefined ? {} : { choicesCount: requestEvent.choicesCount }),
      ...(requestEvent.argumentsCharacters === undefined
        ? {}
        : { argumentsCharacters: requestEvent.argumentsCharacters }),
    },
  })
}

/**
 * Serializes the development-only diagnostic transcript without replacing
 * structured values. The caller must keep this behind transcriptEnabled();
 * these messages can contain household data and must never be emitted in
 * production.
 */
export function serializeTranscript(messages: readonly ToolConversationMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role === "assistant" && "toolCalls" in message)
      return {
        role: message.role,
        text: message.text?.slice(0, TRANSCRIPT_TEXT_MAX_CHARACTERS),
        toolCalls: message.toolCalls.map((call) => ({
          id: call.id,
          name: call.name,
          input: call.input,
        })),
      }
    if (message.role === "tool")
      return {
        role: message.role,
        toolCallId: message.toolCallId,
        name: message.name,
        output: message.output,
      }
    return { role: message.role, text: message.text.slice(0, TRANSCRIPT_TEXT_MAX_CHARACTERS) }
  })
}

/** Records a policy verification attempt without including household or provider payloads. */
export function logPolicyVerification(
  env: Pick<Env, "LOG_LEVEL">,
  workflow: string,
  batch: number,
  policyOrdinal: number,
  { verdict, reason, score, choiceConfidence }: PolicyVerificationDiagnostic,
  occurrence: string,
  turn: number,
): void {
  logRuntime(env, {
    workflow,
    event: "meal-planning-policy-verification",
    outcome: verdict === "verifier-error" ? "failed" : "succeeded",
    details: { verdict, reason, occurrence },
    metrics: {
      batch,
      turn,
      policyOrdinal,
      ...(score !== undefined ? { score } : {}),
      ...(choiceConfidence !== undefined ? { choiceConfidence } : {}),
    },
  })
}

/** Emits per-tool and per-session runtime metadata for one bounded planning session. */
function logAgentSession(env: Env, workflow: string, session: MealPlanningAgentSessionResult): void {
  for (const execution of session.toolExecutions)
    logRuntime(env, {
      workflow,
      event: "meal-planning-agent-tool",
      tool: execution.tool,
      outcome: execution.outcome,
      failureCategory: execution.failureCategory,
      ...(execution.validationPaths?.length
        ? { details: { validationPaths: execution.validationPaths.join(",") } }
        : {}),
    })
  logRuntime(env, {
    workflow,
    event: "meal-planning-agent-session",
    outcome: session.completed ? "succeeded" : "failed",
    failureCategory: session.failureReason,
    metrics: { providerTurns: session.providerTurns, toolCallCount: session.toolCallCount },
  })
  // Conversation bodies can contain household data, so transcript logging is
  // an explicit development-only diagnostic. Reasoning content is omitted.
  if (transcriptEnabled(env)) {
    const transcript = serializeTranscript(session.messages)
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        component: "kipp-runtime",
        workflow,
        event: "meal-planning-agent-transcript",
        outcome: session.completed ? "succeeded" : "failed",
        details: { warning: "development diagnostic; may contain household data" },
        transcript,
      }),
    )
  }
}

/** Sends one deterministic workflow notification through a durable step named by its stable workflow context, so each notification is its own cached step. */
async function notify(env: Env, step: WorkflowStep, chatId: string, message: string, stepName: string): Promise<void> {
  await step.do(stepName, () => createTelegramClient(env.TELEGRAM_BOT_TOKEN).sendMessage(chatId, message))
}
