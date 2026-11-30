import { deterministicWorkflowId, startDeterministicWorkflow } from "../core/edit-workflow"
import type { Env } from "../core/types"
import { createTelegramClient, TELEGRAM_NOTIFY_TIMEOUT_MS } from "../integrations/telegram"
import { logRuntime } from "../runtime/logging"
import { MEAL_RETRY_UNAVAILABLE, mealRetryNotice } from "./messages"
import { MEAL_RETRY_CALLBACK_PREFIX } from "./retry-store"
import { createMealPlanningStore } from "./store"
import type { MealPlanningWorkflowParams } from "./workflow"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Resolves an owner-scoped Retry button and recovers ambiguous Workflow delivery. */
export async function handleTelegramMealRetry(
  env: Env,
  query: { id: string; from: { id: number }; data?: string; message?: { chat: { id: number } } },
): Promise<Response> {
  const telegram = createTelegramClient(env.TELEGRAM_BOT_TOKEN)
  await telegram
    .answerCallbackQuery(query.id, undefined, AbortSignal.timeout(TELEGRAM_NOTIFY_TIMEOUT_MS))
    .catch(() => {})
  if (!query.message) return new Response("OK")
  const chatId = String(query.message.chat.id)
  const send = (message: string) =>
    telegram.sendMessage(chatId, message, {
      signal: AbortSignal.timeout(TELEGRAM_NOTIFY_TIMEOUT_MS),
    })
  const sendUnavailableBestEffort = () => send(MEAL_RETRY_UNAVAILABLE).catch(() => {})
  const token = query.data?.slice(MEAL_RETRY_CALLBACK_PREFIX.length) ?? ""

  try {
    if (!UUID.test(token)) {
      await send(mealRetryNotice("stale"))
      return new Response("OK")
    }
    if (!env.MEAL_PLANNING_DB || !env.MEAL_PLANNING_WORKFLOW) throw new Error("Meal retry unavailable")
    const store = createMealPlanningStore(env.MEAL_PLANNING_DB)
    const workflowId = await deterministicWorkflowId("meal-retry", token)
    const claim = await store.claimMealRetry({ chatId, userId: String(query.from.id), token, workflowId })
    if (claim.outcome === "reconcile") {
      const status = await (await env.MEAL_PLANNING_WORKFLOW.get(workflowId)).status()
      if (status.status === "errored" || status.status === "terminated") {
        await send(mealRetryNotice(await store.rejectMealRetry(claim.identity, "start-failed")))
      } else {
        await send(mealRetryNotice("used"))
      }
      return new Response("OK")
    }
    if (claim.outcome !== "pending") {
      await send(mealRetryNotice(claim.outcome))
      return new Response("OK")
    }
    const { week, ...request } = claim.request
    const status = await startDeterministicWorkflow(env.MEAL_PLANNING_WORKFLOW, workflowId, {
      ...request,
      retry: { identity: claim.identity, week },
    } satisfies MealPlanningWorkflowParams)
    if (status === "complete" || status === "errored" || status === "terminated") {
      const outcome = await store.rejectMealRetry(claim.identity, "start-failed")
      await send(mealRetryNotice(outcome))
    }
    return new Response("OK")
  } catch {
    logRuntime(env, { event: "meal-retry-delivery", outcome: "failed", failureCategory: "transport" })
    await sendUnavailableBestEffort()
    return new Response("Retry meal planning delivery", { status: 503 })
  }
}
