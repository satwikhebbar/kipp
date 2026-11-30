import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import type { Env } from "../core/types"
import type { MealPlanningLiveEvent } from "./agent-workflow"
import { runAgentCenteredMealPlanningWorkflow, runMealPlanningEditWorkflow } from "./agent-workflow"
import type { MealRetryIdentity, MealRetryRequest } from "./retry-store"

export interface MealPlanningWorkflowParams {
  chatId: string
  telegramMessageId: number
  requestText: string
  /** Original Telegram command timestamp, stable across redelivery and retry. */
  invokedAtMs: number
  telegramUpdateId?: number
  userId?: string
  retry?: { identity: MealRetryIdentity; week: MealRetryRequest["week"] }
  edit?: { planInstanceId: string; userId: string; feedback: MealPlanningLiveEvent }
}

/** Durable entrypoint for the bounded agent-centered meal-planning workflow. */
export class MealPlanningWorkflow extends WorkflowEntrypoint<Env, MealPlanningWorkflowParams> {
  override async run(event: WorkflowEvent<MealPlanningWorkflowParams>, step: WorkflowStep): Promise<void> {
    if (event.payload.edit) return runMealPlanningEditWorkflow(this.env, event, step)
    return runAgentCenteredMealPlanningWorkflow(this.env, event, step)
  }
}
