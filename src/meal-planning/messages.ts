import type { MealRetryOutcome } from "./retry-store"
import type { MealPlanRecord, MealPlanVersionRecord } from "./store"
import type { CustomPolicy, MealSchedule } from "./types"

export const MEAL_HELP = `Start a school-week meal plan with /mealplan.

By default the plan covers the current Mon–Sat school week (invoked Mon–Wed)
or the next one (invoked Thu–Sun). Overrides:
/mealplan this week
/mealplan next week`

export const MEAL_AGENT_UNAVAILABLE =
  "The meal-planning agent encountered a technical problem. Please try again shortly."
export const MEAL_PLANNING_INCOMPLETE = "I couldn't complete the meal plan. Please try again."
export const MEAL_PLANNING_ATTEMPTS_EXHAUSTED = "I couldn't complete the meal plan within the available attempts."
export const MEAL_REVISION_ATTEMPTS_EXHAUSTED =
  "I couldn't complete the meal plan revision within the available attempts. You can tap Give feedback to try again."
export const MEAL_RETRY_OFFER = `${MEAL_PLANNING_ATTEMPTS_EXHAUSTED} You can retry the same request.`
export const MEAL_RETRY_RESUBMIT_NOTICE =
  "Retry isn't available right now. Run /mealplan with the same request to try again."
export const MEAL_RETRY_UNAVAILABLE = "I couldn't start the retry right now. You can tap Retry again shortly."
export const MEAL_RETRY_WEEK_CLOSED = "That planning week has closed. Run /mealplan to request a new plan."

const retryNotices: Record<MealRetryOutcome, string> = {
  stale: "This Retry button is no longer current. Use the latest message or start a new /mealplan.",
  used: "This Retry button has already been used.",
  expired: "This Retry button has expired. Run /mealplan to start a new request.",
  "week-closed": MEAL_RETRY_WEEK_CLOSED,
  "timezone-changed": "The planning time zone changed. Run /mealplan to start a new request.",
  "invalid-schedule": "The saved meal schedule needs attention. Review it in /mealsettings, then run /mealplan.",
  "start-failed": "I couldn't start the retry. Run /mealplan to start a new request.",
}

/** Returns the user-facing outcome for a settled or stale Retry action. */
export function mealRetryNotice(outcome: MealRetryOutcome): string {
  return retryNotices[outcome]
}
export const MEAL_STALE_PLAN =
  "This plan was already updated — tap [Give feedback] on the newest plan message to try again."
export const MEAL_PLANNING_CANCELED = "No reply received — run /mealplan to try again."
export const MEAL_FEEDBACK_NOT_APPLIED =
  "No reply received — your feedback was not applied; tap [Give feedback] to try again."
export const MEAL_NO_CHANGES = "No changes — your feedback is noted."
export const MEAL_OPEN_FEEDBACK_PROMPT = "Reply with your feedback for this plan (e.g. 'Wed lunch: too oily')."
export const MEAL_PLAN_ENDED = "This week's plan has ended — run /mealplan for the next week."
export const MEAL_PLAN_GENERATING = "A new meal plan is being generated — please wait before sending feedback."

/** Escapes Telegram legacy-Markdown special characters so dynamic text renders literally. */
export function escapeTelegramMarkdown(text: string): string {
  return text.replace(/[_*`[\]\\]/g, (ch) => `\\${ch}`)
}

/** Formats one stored ISO instant as a short weekday-and-date label (e.g. "Mon Sep 7") in the plan's timezone. */
function formatWeekDay(iso: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: timezone,
  }).format(new Date(iso))
}

/**
 * Renders the active plan as deterministic, phone-friendly fridge-board text:
 * a school-week header, five slot lines per day (dish plus prep and easy-buy
 * markers), and a one-line summary of material trade-offs (labels only, no
 * essay). Pure and snapshot-testable (the plan §7 shape; rendering polish and
 * snapshot tests land with iteration 3).
 */
export function renderPlanMessage(
  plan: MealPlanRecord,
  version: MealPlanVersionRecord,
  schedule: MealSchedule,
  customPolicies: CustomPolicy[],
): string {
  const weekStart = formatWeekDay(plan.weekStart, plan.timezone)
  const weekEnd = formatWeekDay(plan.weekEnd, plan.timezone)
  const lines = [`School week of ${weekStart} – ${weekEnd}`, ""]
  for (const day of schedule.days) {
    lines.push(day)
    for (const slot of schedule.slots) {
      const cell = version.candidate.grid[day]?.[slot.id]
      if (!cell) continue
      lines.push(`  ${slot.name}: ${cell.dish}${cellMarkers(version, cell.dish, cell.priorNightPrep)}`)
      if (cell.recipeVideo?.status === "found" && cell.recipeVideo.url)
        lines.push(`    ${escapeTelegramMarkdown(cell.recipeVideo.title ?? "Recipe video")}: ${cell.recipeVideo.url}`)
    }
    lines.push("")
  }
  const tradeOffs = materialTradeOffs(version, customPolicies)
  if (tradeOffs.length) lines.push(`Trade-offs: ${tradeOffs.join("; ")}`, "")
  while (lines[lines.length - 1] === "") lines.pop()
  return lines.join("\n")
}

/** Renders the compact Telegram notification used when the Mini App is available. */
export function renderPlanLaunchMessage(plan: MealPlanRecord): string {
  const weekStart = formatWeekDay(plan.weekStart, plan.timezone)
  const weekEnd = formatWeekDay(plan.weekEnd, plan.timezone)
  return `School week of ${weekStart} – ${weekEnd}\n\nOpen the review button below to view your meal plan and provide feedback.`
}

/** Returns dish markers: an easy-buy suffix and a prior-night-prep suffix. */
function cellMarkers(version: MealPlanVersionRecord, dish: string, priorNightPrep: boolean): string {
  const markers: string[] = []
  if (version.candidate.easyBuys.includes(dish)) markers.push("easy buy")
  if (priorNightPrep) markers.push("prep")
  return markers.length ? ` (${markers.join(", ")})` : ""
}

/** Returns legacy trade-offs and verified typed compromises using the version's policy identities. */
function materialTradeOffs(version: MealPlanVersionRecord, customPolicies: CustomPolicy[]): string[] {
  const snapshot = version.evaluation.policySnapshot
  const policies = new Map((snapshot ?? customPolicies).map((policy) => [policy.id, policy]))
  const legacy = Object.entries(version.candidate.policyOutcomes).flatMap(([id, outcome]) => {
    if (outcome.outcome !== "trade-off") return []
    const policy = policies.get(snapshot ? id : id.split("/")[0])
    if (snapshot && (!policy || policy.rules !== undefined)) return []
    return [policy?.label ?? id]
  })
  const typed = snapshot
    ? (version.evaluation.policyRuleResults ?? []).flatMap((result) => {
        if (result.evaluator !== "free-form" || result.verdict !== "supported" || result.claim?.outcome !== "trade-off")
          return []
        const policy = policies.get(result.policyId)
        if (
          !Array.isArray(policy?.rules) ||
          !policy.rules.some((rule) => rule?.type === "free-form" && rule.id === result.ruleId)
        )
          return []
        return [`${policy.label} (${result.ruleId})`]
      })
    : []
  return [...legacy, ...typed]
}
