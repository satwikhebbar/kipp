import type { MealPlanGenerationRecord, StartPlanGenerationInput, StoredMealProfile } from "./store"
import type { ResolvedPlanningWeek } from "./week"

export const MEAL_RETRY_LIFETIME_MS = 86_400_000
export const MEAL_RETRY_CALLBACK_PREFIX = "mr:"
const ADMISSION_WRITE_ID_BYTES = 16
const DB_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"

export interface MealRetryRequest {
  chatId: string
  userId: string
  telegramMessageId: number
  requestText: string
  invokedAtMs: number
  telegramUpdateId?: number
  week: ResolvedPlanningWeek & { timezone: string }
}

type Rejection = "week-closed" | "expired" | "timezone-changed" | "invalid-schedule" | "start-failed"
type RetryState = "offered" | "pending" | "used" | Rejection

export interface MealRetryIdentity {
  chatId: string
  sourceId: string
  token: string
  workflowId: string
}

export type MealRetryOutcome = "stale" | "used" | Rejection
type ClaimResult =
  | { outcome: MealRetryOutcome }
  | { outcome: "reconcile"; identity: MealRetryIdentity }
  | {
      outcome: "pending"
      identity: MealRetryIdentity
      request: MealRetryRequest
    }

interface RetryAdmission extends StartPlanGenerationInput {
  identity: MealRetryIdentity
  profileVersion: number
  weekCutoff: string
  rejection?: "timezone-changed" | "invalid-schedule"
}

interface RetryOffer {
  generationId: string
  token: string
  request: MealRetryRequest
  expiresAt: string
  weekCutoff: string
}

export interface MealRetryStore {
  admitMealCommand(input: StartPlanGenerationInput & { invokedAtMs: number; updateOrder: number }): Promise<boolean>
  armMealRetry(offer: RetryOffer): Promise<"offered" | "week-closed" | "stale">
  mealRetryDeliveryStatus(
    chatId: string,
    generationId: string,
    token: string,
  ): Promise<"offered" | "week-closed" | "stale">
  claimMealRetry(input: { chatId: string; userId: string; token: string; workflowId: string }): Promise<ClaimResult>
  markMealRetryPlanningStarted(identity: MealRetryIdentity): Promise<boolean>
  admitMealRetry(input: RetryAdmission): Promise<"admitted" | "profile-changed" | MealRetryOutcome>
  rejectMealRetry(identity: MealRetryIdentity, reason: Rejection): Promise<MealRetryOutcome>
}

interface RetryRow {
  chat_id: string
  generation_id: string
  invoked_at_ms: number
  update_order: number
  token: string | null
  owner_id: string | null
  expires_at: string | null
  forget_at: string | null
  week_end: string | null
  retry_workflow_id: string | null
  state: RetryState | null
  request_json: string | null
  planning_started: number
}

const clearOffer = `token = NULL, owner_id = NULL, expires_at = NULL, forget_at = NULL,
  week_end = NULL, retry_workflow_id = NULL, state = NULL, request_json = NULL, planning_started = 1`

const leaseFromAdmission = `INSERT INTO meal_plan_generation
  (chat_id, generation_id, status, started_at, expires_at, updated_at)
  SELECT chat_id, generation_id, 'generating', ${DB_NOW}, ?, ${DB_NOW}
  FROM meal_plan_retry WHERE chat_id = ? AND admission_write_id = ?
  ON CONFLICT(chat_id) DO UPDATE SET generation_id = excluded.generation_id, status = 'generating',
    started_at = excluded.started_at, expires_at = excluded.expires_at, updated_at = excluded.updated_at`

const pendingMatch = "chat_id = ? AND generation_id = ? AND token = ? AND retry_workflow_id = ? AND state = 'pending'"

/** Returns the bindings for a conditional transition of the current pending offer. */
function pendingKey(identity: MealRetryIdentity): [string, string, string, string] {
  return [identity.chatId, identity.sourceId, identity.token, identity.workflowId]
}

/** Converts a retained row to an owner-visible terminal outcome. */
function terminalOutcome(row: Pick<RetryRow, "state"> | undefined | null): MealRetryOutcome {
  if (!row?.state || row.state === "offered" || row.state === "pending") return "stale"
  return row.state
}

/** Bounds owner-visible outcome retention independently of the request lifetime. */
function forgetAt(expiresAt: string): string {
  return new Date(Date.parse(expiresAt) + MEAL_RETRY_LIFETIME_MS).toISOString()
}

/** Marks the specific write that authorized the following lease mutation in the batch. */
function admissionWriteId(): string {
  return crypto.getRandomValues(new Uint8Array(ADMISSION_WRITE_ID_BYTES)).join("-")
}

/** Persists retry authority and generation admission in the same D1 database as the active plan. */
export function createD1MealRetryStore(db: D1Database): MealRetryStore {
  const prune = () => [
    db
      .prepare(`UPDATE meal_plan_retry SET request_json = NULL,
      state = CASE WHEN week_end <= ${DB_NOW} THEN 'week-closed' ELSE 'expired' END
      WHERE request_json IS NOT NULL AND expires_at <= ${DB_NOW}`)
      .bind(),
    db.prepare(`UPDATE meal_plan_retry SET ${clearOffer} WHERE token IS NOT NULL AND forget_at <= ${DB_NOW}`).bind(),
  ]
  const lease = (input: StartPlanGenerationInput, writeId: string) =>
    db.prepare(leaseFromAdmission).bind(input.expiresAt, input.chatId, writeId)

  return {
    async admitMealCommand(input) {
      const writeId = admissionWriteId()
      const results = await db.batch<{ generation_id: string }>([
        ...prune(),
        db
          .prepare(`INSERT INTO meal_plan_retry (chat_id, generation_id, invoked_at_ms, update_order, admission_write_id)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(chat_id) DO UPDATE SET generation_id = excluded.generation_id,
            invoked_at_ms = excluded.invoked_at_ms, update_order = excluded.update_order,
            admission_write_id = excluded.admission_write_id, ${clearOffer}
          WHERE (excluded.invoked_at_ms, excluded.update_order) >
                (meal_plan_retry.invoked_at_ms, meal_plan_retry.update_order)`)
          .bind(input.chatId, input.generationId, input.invokedAtMs, input.updateOrder, writeId),
        lease(input, writeId),
        db.prepare("SELECT generation_id FROM meal_plan_retry WHERE chat_id = ?").bind(input.chatId),
      ])
      return results.at(-1)?.results[0]?.generation_id === input.generationId
    },

    async armMealRetry(offer) {
      const { request, token, generationId, expiresAt, weekCutoff } = offer
      const results = await db.batch<{ offered: number; week_closed: number; generation_id: string }>([
        ...prune(),
        db
          .prepare(`UPDATE meal_plan_retry SET token = ?, owner_id = ?, expires_at = ?, forget_at = ?,
          week_end = ?, retry_workflow_id = NULL, state = 'offered', request_json = ?
          WHERE chat_id = ? AND generation_id = ? AND ? > ${DB_NOW}
            AND (state IS NULL OR state = 'used')
            AND NOT EXISTS (SELECT 1 FROM meal_plan_generation WHERE chat_id = ? AND generation_id <> ?
              AND status = 'generating' AND expires_at > ${DB_NOW})`)
          .bind(
            token,
            request.userId,
            expiresAt,
            forgetAt(expiresAt),
            weekCutoff,
            JSON.stringify(request),
            request.chatId,
            generationId,
            expiresAt,
            request.chatId,
            generationId,
          ),
        db
          .prepare(`DELETE FROM meal_plan_generation WHERE chat_id = ? AND generation_id = ?
          AND EXISTS (SELECT 1 FROM meal_plan_retry WHERE chat_id = ? AND generation_id = ? AND token = ?)`)
          .bind(request.chatId, generationId, request.chatId, generationId, token),
        db
          .prepare(`SELECT generation_id, token = ? AND state IN ('offered', 'pending') AS offered,
          ? <= ${DB_NOW} AS week_closed FROM meal_plan_retry WHERE chat_id = ?`)
          .bind(token, weekCutoff, request.chatId),
      ])
      const row = results.at(-1)?.results[0]
      if (!row || row.generation_id !== generationId) return "stale"
      if (row.offered) return "offered"
      return row.week_closed ? "week-closed" : "stale"
    },

    async mealRetryDeliveryStatus(chatId, generationId, token) {
      const row = await db
        .prepare(`SELECT (state = 'week-closed' OR week_end <= ${DB_NOW}) AS closed, expires_at > ${DB_NOW} AS unexpired
        FROM meal_plan_retry WHERE chat_id = ? AND generation_id = ? AND token = ?
          AND state IN ('offered', 'pending', 'week-closed')`)
        .bind(chatId, generationId, token)
        .first<{ closed: number; unexpired: number }>()
      if (row?.closed) return "week-closed"
      return row?.unexpired ? "offered" : "stale"
    },

    async claimMealRetry(input) {
      const { chatId, userId, token, workflowId } = input
      const scope = [chatId, token, userId] as const
      const results = await db.batch<RetryRow & { reconcile: number }>([
        db
          .prepare(`UPDATE meal_plan_retry SET ${clearOffer}
          WHERE chat_id = ? AND token = ? AND owner_id = ? AND forget_at <= ${DB_NOW}`)
          .bind(...scope),
        db
          .prepare(`UPDATE meal_plan_retry SET request_json = NULL,
          state = CASE WHEN week_end <= ${DB_NOW} THEN 'week-closed' ELSE 'expired' END
          WHERE chat_id = ? AND token = ? AND owner_id = ? AND request_json IS NOT NULL AND expires_at <= ${DB_NOW}`)
          .bind(...scope),
        db
          .prepare(`UPDATE meal_plan_retry SET state = 'pending', retry_workflow_id = ?
          WHERE chat_id = ? AND token = ? AND owner_id = ? AND state = 'offered' AND expires_at > ${DB_NOW}`)
          .bind(workflowId, ...scope),
        db
          .prepare(`SELECT *, state = 'used' AND planning_started = 0
          AND generation_id = retry_workflow_id AND retry_workflow_id = ? AS reconcile
          FROM meal_plan_retry WHERE chat_id = ? AND token = ? AND owner_id = ?`)
          .bind(workflowId, ...scope),
      ])
      const row = results.at(-1)?.results[0]
      if (!row) return { outcome: "stale" }
      if (row.reconcile)
        return {
          outcome: "reconcile",
          identity: { chatId, token, sourceId: row.generation_id, workflowId },
        }
      if (row.state !== "pending" || !row.request_json || row.retry_workflow_id !== workflowId)
        return { outcome: terminalOutcome(row) }
      return {
        outcome: "pending",
        identity: { chatId, token, sourceId: row.generation_id, workflowId },
        request: JSON.parse(row.request_json) as MealRetryRequest,
      }
    },

    async markMealRetryPlanningStarted(identity) {
      const match = "chat_id = ? AND generation_id = ? AND token = ? AND retry_workflow_id = ? AND state = 'used'"
      const params = [identity.chatId, identity.workflowId, identity.token, identity.workflowId] as const
      const results = await db.batch<{ started: number }>([
        db
          .prepare(`UPDATE meal_plan_retry SET planning_started = 1 WHERE ${match} AND planning_started = 0`)
          .bind(...params),
        db.prepare(`SELECT planning_started = 1 AS started FROM meal_plan_retry WHERE ${match}`).bind(...params),
      ])
      return Boolean(results.at(-1)?.results[0]?.started)
    },

    async admitMealRetry(input) {
      const writeId = admissionWriteId()
      const key = pendingKey(input.identity)
      const profileVersionMatches = "EXISTS (SELECT 1 FROM meal_profile WHERE chat_id = ? AND version = ?)"
      const profile = [input.chatId, input.profileVersion] as const
      const results = await db.batch<
        Pick<RetryRow, "state" | "generation_id"> & {
          admitted: number
          expired: number
          closed: number
          profile_matches: number
        }
      >([
        db
          .prepare(`UPDATE meal_plan_retry SET generation_id = ?, admission_write_id = ?, state = 'used', request_json = NULL,
            planning_started = 0
          WHERE ${pendingMatch} AND expires_at > ${DB_NOW} AND week_end > ${DB_NOW}
            AND ? > ${DB_NOW} AND ? IS NULL AND ${profileVersionMatches}`)
          .bind(input.generationId, writeId, ...key, input.weekCutoff, input.rejection ?? null, ...profile),
        lease(input, writeId),
        db
          .prepare(`SELECT state, generation_id, generation_id = ? AND state = 'used' AS admitted, expires_at <= ${DB_NOW} AS expired,
          (? <= ${DB_NOW} OR week_end <= ${DB_NOW}) AS closed, ${profileVersionMatches} AS profile_matches
          FROM meal_plan_retry WHERE chat_id = ? AND token = ? AND retry_workflow_id = ?`)
          .bind(
            input.generationId,
            input.weekCutoff,
            ...profile,
            input.chatId,
            input.identity.token,
            input.identity.workflowId,
          ),
      ])
      const row = results.at(-1)?.results[0]
      if (!row) return "stale"
      if (row.admitted) return "admitted"
      if (row.state !== "pending" || row.generation_id !== input.identity.sourceId) return terminalOutcome(row)
      if (!row.profile_matches) return "profile-changed"
      if (row.closed) return "week-closed"
      if (row.expired) return "expired"
      return input.rejection ?? "stale"
    },

    async rejectMealRetry(identity, reason) {
      const admittedKey = [identity.chatId, identity.workflowId, identity.token, identity.workflowId] as const
      const admittedMatch = "chat_id = ? AND generation_id = ? AND token = ? AND retry_workflow_id = ?"
      // Durable admission state distinguishes failed entry from a retry that reached planning.
      const releaseUncheckpointed =
        reason === "start-failed"
          ? [
              db
                .prepare(`UPDATE meal_plan_retry SET state = 'start-failed'
          WHERE ${admittedMatch} AND state = 'used' AND planning_started = 0`)
                .bind(...admittedKey),
              db
                .prepare(`DELETE FROM meal_plan_generation WHERE chat_id = ? AND generation_id = ?
          AND EXISTS (SELECT 1 FROM meal_plan_retry WHERE ${admittedMatch} AND state = 'start-failed')`)
                .bind(identity.chatId, identity.workflowId, ...admittedKey),
            ]
          : []
      const results = await db.batch<Pick<RetryRow, "state">>([
        db
          .prepare(`UPDATE meal_plan_retry SET
          state = CASE WHEN week_end <= ${DB_NOW} THEN 'week-closed'
            WHEN ? = 'week-closed' THEN 'week-closed' WHEN expires_at <= ${DB_NOW} THEN 'expired' ELSE ? END,
          request_json = NULL WHERE ${pendingMatch}`)
          .bind(reason, reason, ...pendingKey(identity)),
        ...releaseUncheckpointed,
        db
          .prepare("SELECT state FROM meal_plan_retry WHERE chat_id = ? AND token = ?")
          .bind(identity.chatId, identity.token),
      ])
      return terminalOutcome(results.at(-1)?.results[0])
    },
  }
}

/** Builds the retry fields of a new generation record. */
function blankOffer() {
  return {
    token: null,
    owner_id: null,
    expires_at: null,
    forget_at: null,
    week_end: null,
    retry_workflow_id: null,
    state: null,
    request_json: null,
    planning_started: 1,
  }
}

/** Mirrors the SQL transitions for tests and in-memory store consumers. */
export function createMemoryMealRetryStore(
  rows: Map<string, RetryRow>,
  generations: Map<string, MealPlanGenerationRecord>,
  profiles: Map<string, StoredMealProfile>,
): MealRetryStore {
  const pruneOffer = (row: RetryRow, now: string) => {
    if (row.forget_at && row.forget_at <= now) Object.assign(row, blankOffer())
    else if (row.request_json && row.expires_at && row.expires_at <= now) {
      row.state = row.week_end && row.week_end <= now ? "week-closed" : "expired"
      row.request_json = null
    }
  }
  const prune = (now: string) => {
    for (const row of rows.values()) pruneOffer(row, now)
  }
  const takeLease = (input: StartPlanGenerationInput, now: string) => {
    generations.set(input.chatId, {
      chatId: input.chatId,
      generationId: input.generationId,
      expiresAt: input.expiresAt,
      status: "generating",
      startedAt: now,
      updatedAt: now,
    })
  }
  const matches = (row: RetryRow, id: MealRetryIdentity) =>
    row.generation_id === id.sourceId &&
    row.token === id.token &&
    row.retry_workflow_id === id.workflowId &&
    row.state === "pending"

  return {
    async admitMealCommand(input) {
      const now = new Date().toISOString()
      prune(now)
      const row = rows.get(input.chatId)
      if (
        row &&
        (row.invoked_at_ms > input.invokedAtMs ||
          (row.invoked_at_ms === input.invokedAtMs && row.update_order >= input.updateOrder))
      )
        return row.generation_id === input.generationId
      rows.set(input.chatId, {
        ...blankOffer(),
        chat_id: input.chatId,
        generation_id: input.generationId,
        invoked_at_ms: input.invokedAtMs,
        update_order: input.updateOrder,
      })
      takeLease(input, now)
      return true
    },

    async armMealRetry({ request, token, generationId, expiresAt, weekCutoff }) {
      const now = new Date().toISOString()
      prune(now)
      const row = rows.get(request.chatId)
      if (!row || row.generation_id !== generationId) return "stale"
      const generation = generations.get(request.chatId)
      if (
        (!row.state || row.state === "used") &&
        expiresAt > now &&
        (!generation ||
          generation.generationId === generationId ||
          generation.status !== "generating" ||
          generation.expiresAt <= now)
      ) {
        Object.assign(row, {
          token,
          owner_id: request.userId,
          expires_at: expiresAt,
          forget_at: forgetAt(expiresAt),
          week_end: weekCutoff,
          retry_workflow_id: null,
          state: "offered",
          request_json: JSON.stringify(request),
        })
        generations.delete(request.chatId)
      }
      if (row.token === token && (row.state === "offered" || row.state === "pending")) return "offered"
      return weekCutoff <= now ? "week-closed" : "stale"
    },

    async mealRetryDeliveryStatus(chatId, generationId, token) {
      const row = rows.get(chatId)
      if (row?.generation_id !== generationId || row.token !== token) return "stale"
      const now = new Date().toISOString()
      if (row.state !== "offered" && row.state !== "pending" && row.state !== "week-closed") return "stale"
      if (row.state === "week-closed" || (row.week_end && row.week_end <= now)) return "week-closed"
      return row.expires_at && row.expires_at > now ? "offered" : "stale"
    },

    async claimMealRetry({ chatId, userId, token, workflowId }) {
      const row = rows.get(chatId)
      if (!row || row.token !== token || row.owner_id !== userId) return { outcome: "stale" }
      pruneOffer(row, new Date().toISOString())
      if (row.state === "offered") {
        row.state = "pending"
        row.retry_workflow_id = workflowId
      }
      if (
        row.state === "used" &&
        row.planning_started === 0 &&
        row.generation_id === workflowId &&
        row.retry_workflow_id === workflowId
      )
        return { outcome: "reconcile", identity: { chatId, token, sourceId: row.generation_id, workflowId } }
      if (row.state !== "pending" || !row.request_json || row.retry_workflow_id !== workflowId)
        return { outcome: terminalOutcome(row) }
      return {
        outcome: "pending",
        identity: { chatId, token, sourceId: row.generation_id, workflowId },
        request: JSON.parse(row.request_json) as MealRetryRequest,
      }
    },

    async markMealRetryPlanningStarted(identity) {
      const row = rows.get(identity.chatId)
      if (
        row?.state !== "used" ||
        row.generation_id !== identity.workflowId ||
        row.token !== identity.token ||
        row.retry_workflow_id !== identity.workflowId
      )
        return false
      row.planning_started = 1
      return true
    },

    async admitMealRetry(input) {
      const now = new Date().toISOString()
      const row = rows.get(input.chatId)
      if (!row || row.token !== input.identity.token || row.retry_workflow_id !== input.identity.workflowId)
        return "stale"
      if (row.generation_id === input.generationId && row.state === "used") return "admitted"
      if (!matches(row, input.identity)) return terminalOutcome(row)
      if (profiles.get(input.chatId)?.configurationVersion !== input.profileVersion) return "profile-changed"
      if (input.weekCutoff <= now || (row.week_end && row.week_end <= now)) return "week-closed"
      if (row.expires_at && row.expires_at <= now) return "expired"
      if (input.rejection) return input.rejection
      row.generation_id = input.generationId
      row.state = "used"
      row.request_json = null
      row.planning_started = 0
      takeLease(input, now)
      return "admitted"
    },

    async rejectMealRetry(identity, reason) {
      const row = rows.get(identity.chatId)
      if (!row || row.token !== identity.token) return "stale"
      const lease = generations.get(identity.chatId)
      if (
        reason === "start-failed" &&
        row.state === "used" &&
        row.planning_started === 0 &&
        row.generation_id === identity.workflowId &&
        row.retry_workflow_id === identity.workflowId
      ) {
        row.state = "start-failed"
        if (lease?.generationId === identity.workflowId) generations.delete(identity.chatId)
      }
      if (matches(row, identity)) {
        const now = new Date().toISOString()
        if (row.week_end && row.week_end <= now) row.state = "week-closed"
        else if (reason !== "week-closed" && row.expires_at && row.expires_at <= now) row.state = "expired"
        else row.state = reason
        row.request_json = null
      }
      return terminalOutcome(row)
    },
  }
}
