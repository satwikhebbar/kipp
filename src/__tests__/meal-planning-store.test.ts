import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { computeVersionCost } from "../core/cost"
import { handleMealCompletionCron } from "../meal-planning/completion-cron"
import {
  type CreateActivePlanInput,
  createInMemoryMealPlanningStore,
  createMealPlanningStore,
  type InMemoryMealPlanningBacking,
  MAX_MEAL_PLAN_HISTORY,
  type MealPlanningStore,
  PlanWeekClosedError,
  type PromotePlanVersionInput,
  SEED_PROFILE,
  SEED_SCHEDULE,
  upgradeLegacyHalfDaySnackDefinitions,
  upgradeLegacyMealSchedule,
} from "../meal-planning/store"
import type { MealDefinition, MealPlanCandidate, MealPlanEvaluation } from "../meal-planning/types"
import { createClockedD1TestDb, createD1TestDb, d1Count, d1Scalar } from "./d1-test-db"

const CHAT = "chat-1"
const WEEKS = { weekStart: "2999-09-07T00:00:00.000Z", weekEnd: "2999-09-12T23:59:59.000Z" }

describe.each(["D1", "memory"])("meal retry authority (%s)", (backend) => {
  /** Uses a common test clock for the two persistence implementations. */
  async function offeredRetry(expiresAt = "2026-09-10T03:30:00.000Z", arm = true) {
    const store =
      backend === "D1" ? createMealPlanningStore(createClockedD1TestDb().d1) : createInMemoryMealPlanningStore()
    const profile = await store.loadOrCreateProfile(CHAT)
    const lease = { chatId: CHAT, generationId: "source", expiresAt: "2026-09-09T05:00:00.000Z" }
    const invokedAtMs = Date.now()
    const week = {
      weekStart: "2026-09-06T18:30:00.000Z",
      weekEnd: "2026-09-12T18:29:59.000Z",
      timezone: "Asia/Kolkata",
    }
    const request = {
      chatId: CHAT,
      userId: "owner",
      telegramMessageId: 1,
      requestText: "weekly request",
      invokedAtMs,
      week,
    }
    const button = { chatId: CHAT, userId: "owner", token: "token", workflowId: "child" }
    await expect(store.admitMealCommand({ ...lease, invokedAtMs, updateOrder: 1 })).resolves.toBe(true)
    const offer = { ...button, request, generationId: "source", expiresAt, weekCutoff: week.weekEnd }
    if (arm) {
      await expect(store.armMealRetry(offer)).resolves.toBe("offered")
      await expect(store.armMealRetry(offer)).resolves.toBe("offered")
      expect(await store.activePlanGeneration(CHAT)).toBeNull()
    }
    return { store, profile, lease, invokedAtMs, button, request, offer }
  }

  it("enforces ownership, stable claims, one admission, and generation supersession", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.parse("2026-09-09T03:30:00.000Z"))
    try {
      const { store, profile, lease, invokedAtMs, button, request } = await offeredRetry()
      await expect(store.claimMealRetry({ ...button, userId: "foreign" })).resolves.toEqual({ outcome: "stale" })
      await expect(store.claimMealRetry({ ...button, chatId: "foreign" })).resolves.toEqual({ outcome: "stale" })
      const claim = await store.claimMealRetry(button)
      if (claim.outcome !== "pending") throw new Error("expected a pending Retry")
      expect(claim.request).toEqual(request)
      await expect(store.claimMealRetry(button)).resolves.toEqual(claim)
      const retry = {
        ...lease,
        generationId: "child",
        identity: claim.identity,
        profileVersion: profile.configurationVersion,
        weekCutoff: request.week.weekEnd,
      }
      await expect(store.admitMealRetry({ ...retry, profileVersion: profile.configurationVersion + 1 })).resolves.toBe(
        "profile-changed",
      )
      await expect(store.admitMealRetry(retry)).resolves.toBe("admitted")
      await expect(store.admitMealRetry(retry)).resolves.toBe("admitted")
      await expect(store.markMealRetryPlanningStarted(claim.identity)).resolves.toBe(true)
      await expect(store.rejectMealRetry(claim.identity, "start-failed")).resolves.toBe("used")
      await expect(store.claimMealRetry(button)).resolves.toEqual({ outcome: "used" })
      await expect(store.admitMealCommand({ ...lease, invokedAtMs, updateOrder: 1 })).resolves.toBe(false)
      expect((await store.activePlanGeneration(CHAT))?.generationId).toBe("child")

      const next = { ...button, token: "second-token", workflowId: "second-child" }
      await store.armMealRetry({
        ...next,
        request,
        generationId: "child",
        expiresAt: lease.expiresAt,
        weekCutoff: request.week.weekEnd,
      })
      const queued = await store.claimMealRetry(next)
      if (queued.outcome !== "pending") throw new Error("expected a new pending Retry")
      await store.admitMealCommand({ ...lease, generationId: "newer-command", invokedAtMs, updateOrder: 2 })
      await expect(store.claimMealRetry(button)).resolves.toEqual({ outcome: "stale" })
      await expect(
        store.admitMealRetry({ ...retry, generationId: next.workflowId, identity: queued.identity }),
      ).resolves.toBe("stale")
      expect((await store.activePlanGeneration(CHAT))?.generationId).toBe("newer-command")
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["expired", "week-closed"] as const)("rejects a pending retry at the %s boundary", async (outcome) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.parse("2026-09-09T03:30:00.000Z"))
    try {
      const deadline = "2026-09-09T04:00:00.000Z"
      const { store, profile, lease, button, request } = await offeredRetry(deadline)
      const claim = await store.claimMealRetry(button)
      if (claim.outcome !== "pending") throw new Error("expected a pending Retry")
      vi.setSystemTime(Date.parse(deadline))
      await expect(
        store.admitMealRetry({
          ...lease,
          generationId: button.workflowId,
          identity: claim.identity,
          profileVersion: profile.configurationVersion,
          weekCutoff: outcome === "week-closed" ? deadline : request.week.weekEnd,
        }),
      ).resolves.toBe(outcome)
      expect(await store.activePlanGeneration(CHAT)).toBeNull()
      await expect(store.rejectMealRetry(claim.identity, outcome)).resolves.toBe(outcome)
      await expect(store.claimMealRetry(button)).resolves.toEqual({ outcome })
    } finally {
      vi.useRealTimers()
    }
  })

  it("cannot commit after the original cutoff even if the current schedule extends the week", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.parse("2026-09-09T03:30:00.000Z"))
    try {
      const { store, profile, lease, button, request } = await offeredRetry()
      const claim = await store.claimMealRetry(button)
      if (claim.outcome !== "pending") throw new Error("expected a pending Retry")
      const cutoff = "2026-09-09T04:00:00.000Z"
      await expect(
        store.admitMealRetry({
          ...lease,
          generationId: button.workflowId,
          identity: claim.identity,
          profileVersion: profile.configurationVersion,
          weekCutoff: cutoff,
        }),
      ).resolves.toBe("admitted")
      vi.setSystemTime(Date.parse(cutoff))
      await expect(
        store.createActivePlan(
          createInput({ generationId: button.workflowId, weekEnd: request.week.weekEnd, retryWeekCutoff: cutoff }),
        ),
      ).rejects.toBeInstanceOf(PlanWeekClosedError)
      expect(await store.activePlan(CHAT)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("offers after the generation lease expires but stays silent after supersession", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.parse("2026-09-09T03:30:00.000Z"))
    try {
      const { store, lease, offer } = await offeredRetry("2026-09-10T03:30:00.000Z", false)
      await store.finishPlanGeneration(CHAT, lease.generationId)
      await expect(store.armMealRetry(offer)).resolves.toBe("offered")

      const newer = await offeredRetry("2026-09-10T03:30:00.000Z", false)
      await newer.store.startPlanGeneration({ ...newer.lease, generationId: "successor" })
      await expect(newer.store.armMealRetry(newer.offer)).resolves.toBe("stale")
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([false, true])("settles lost admission without releasing another lease (replaced=%s)", async (replaced) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.parse("2026-09-09T03:30:00.000Z"))
    try {
      const { store, profile, lease, button, request } = await offeredRetry()
      const claim = await store.claimMealRetry(button)
      if (claim.outcome !== "pending") throw new Error("expected a pending Retry")
      await expect(
        store.admitMealRetry({
          ...lease,
          generationId: button.workflowId,
          identity: claim.identity,
          profileVersion: profile.configurationVersion,
          weekCutoff: request.week.weekEnd,
        }),
      ).resolves.toBe("admitted")

      if (replaced) await store.startPlanGeneration({ ...lease, generationId: "different-run" })
      else await store.finishPlanGeneration(CHAT, button.workflowId)
      const outcome = "start-failed"
      await expect(store.rejectMealRetry(claim.identity, "start-failed")).resolves.toBe(outcome)
      await expect(store.rejectMealRetry(claim.identity, "start-failed")).resolves.toBe(outcome)
      await expect(store.claimMealRetry(button)).resolves.toEqual({ outcome })
      expect((await store.activePlanGeneration(CHAT))?.generationId).toBe(replaced ? "different-run" : undefined)
    } finally {
      vi.useRealTimers()
    }
  })
})

function candidate(grid = {}): MealPlanCandidate {
  return { grid, easyBuys: [], policyOutcomes: { "snack-policy": { outcome: "satisfied", rationale: "dry snacks" } } }
}

function evaluation(): MealPlanEvaluation {
  return {
    pass: true,
    failures: [],
    measurements: {
      morningCookByDay: {},
      morningCookMax: 0,
      priorNightPrepByDay: {},
      priorNightPrepMax: 0,
      dishRepeatCount: 0,
      dishRepeats: [],
      inventoryUsed: [],
      easyBuyCount: 0,
    },
  }
}

function createInput(overrides: Partial<CreateActivePlanInput> = {}): CreateActivePlanInput {
  return {
    planId: "plan-1",
    chatId: CHAT,
    ...WEEKS,
    timezone: "Asia/Kolkata",
    schedule: SEED_SCHEDULE,
    establishedMealDefinitions: SEED_PROFILE.mealDefinitions ?? [],
    instanceId: "instance-1",
    generationId: "generation-1",
    candidate: candidate(),
    evaluation: evaluation(),
    weeklyInventory: { items: [], notes: [] },
    weeklyExceptions: { items: [] },
    allowNewFoodsSnapshot: true,
    ...overrides,
  }
}

function promoteInput(overrides: Partial<PromotePlanVersionInput> = {}): PromotePlanVersionInput {
  return {
    planId: "plan-1",
    chatId: CHAT,
    baseVersion: 1,
    profileConfigurationVersion: 1,
    candidate: candidate({
      Mon: { breakfast: { dish: "poha", vegetarian: true, items: ["poha"], cookMinutes: 10, priorNightPrep: false } },
    }),
    evaluation: evaluation(),
    ...overrides,
  }
}

/** Creates a store with the chat's profile row present, matching the workflow's load-before-plan ordering (§6 step 1). */
async function newStore(backing?: InMemoryMealPlanningBacking): Promise<MealPlanningStore> {
  const store = createInMemoryMealPlanningStore(backing ? { backing } : {})
  await store.loadOrCreateProfile(CHAT)
  return store
}

async function createPlan(store: MealPlanningStore, input: CreateActivePlanInput) {
  await store.startPlanGeneration({
    chatId: input.chatId,
    generationId: input.generationId,
    expiresAt: "2999-01-01T00:00:00.000Z",
  })
  return store.createActivePlan(input)
}

describe("createInMemoryMealPlanningStore", () => {
  it.each(["in-memory", "D1"] as const)("upgrades only the untouched legacy Friday policy (%s)", async (backend) => {
    const { db, d1 } = createD1TestDb()
    const store = backend === "D1" ? createMealPlanningStore(d1) : createInMemoryMealPlanningStore()
    const initial = await store.loadOrCreateProfile(CHAT)
    const legacyValue =
      "School-day meals are planned healthy and nutritious by default. Friday is the single scheduled exception: one indulgent treat (e.g., a sweeter breakfast, a richer dish, or a dessert) may appear that day. The treat never relaxes hard dietary exclusions, vegetarian school meals, the dry/packable snack rule, the school rule against biscuits/chips/junk in packed meals, the morning cook budget, or the prior-night-prep rules."
    if (backend === "D1") {
      db.prepare("UPDATE meal_profile SET custom_policies_json = ?, version = 3 WHERE chat_id = ?").run(
        JSON.stringify(
          initial.customPolicies.map((policy) =>
            policy.id === "cheat-day" ? { ...policy, value: legacyValue } : policy,
          ),
        ),
        CHAT,
      )
    } else {
      initial.customPolicies = initial.customPolicies.map((policy) =>
        policy.id === "cheat-day" ? { ...policy, value: legacyValue } : policy,
      )
      initial.configurationVersion = 3
    }
    const legacy = await store.loadOrCreateProfile(CHAT)
    expect(legacy.configurationVersion).toBe(4)
    expect(legacy.customPolicies.find((policy) => policy.id === "cheat-day")?.value).toContain(
      "The household may plan one special treat on Friday",
    )
    expect((await store.loadOrCreateProfile(CHAT)).configurationVersion).toBe(4)

    const customized = backend === "D1" ? await store.loadOrCreateProfile(CHAT) : initial
    customized.customPolicies = customized.customPolicies.map((policy) =>
      policy.id === "cheat-day" ? { ...policy, value: "Keep my Friday rule" } : policy,
    )
    customized.configurationVersion = 5
    if (backend === "D1") {
      db.prepare("UPDATE meal_profile SET custom_policies_json = ?, version = 5 WHERE chat_id = ?").run(
        JSON.stringify(customized.customPolicies),
        CHAT,
      )
    }
    const kept = await store.loadOrCreateProfile(CHAT)
    expect(kept.configurationVersion).toBe(5)
    expect(kept.customPolicies.find((policy) => policy.id === "cheat-day")?.value).toBe("Keep my Friday rule")
  })

  it.each(
    (["in-memory", "D1"] as const).flatMap((backend) =>
      (["id", "label", "scope", "rules", "removed"] as const).map((customization) => [backend, customization] as const),
    ),
  )("preserves a customized or removed legacy Friday policy (%s, %s)", async (backend, customization) => {
    const { db, d1 } = createD1TestDb()
    const store = backend === "D1" ? createMealPlanningStore(d1) : createInMemoryMealPlanningStore()
    const initial = await store.loadOrCreateProfile(CHAT)
    const legacyValue =
      "School-day meals are planned healthy and nutritious by default. Friday is the single scheduled exception: one indulgent treat (e.g., a sweeter breakfast, a richer dish, or a dessert) may appear that day. The treat never relaxes hard dietary exclusions, vegetarian school meals, the dry/packable snack rule, the school rule against biscuits/chips/junk in packed meals, the morning cook budget, or the prior-night-prep rules."
    const customized = initial.customPolicies.flatMap((policy) => {
      if (policy.id !== "cheat-day") return [policy]
      if (customization === "removed") return []
      const legacy = { ...policy, value: legacyValue }
      if (customization === "id") return [{ ...legacy, id: "family-friday-policy" }]
      if (customization === "label") return [{ ...legacy, label: "Our Friday plan" }]
      if (customization === "rules")
        return [
          {
            ...legacy,
            rules: [
              {
                id: "limit",
                type: "structured" as const,
                evaluator: "weekly-dish-limit-v1" as const,
                parameters: { maxAppearances: 2 },
                onFailure: "block" as const,
                onUncertainty: "warn" as const,
              },
            ],
          },
        ]
      return [{ ...legacy, scope: "current_week" as const }]
    })
    const nextVersion = initial.configurationVersion + 1
    if (backend === "D1") {
      db.prepare("UPDATE meal_profile SET custom_policies_json = ?, version = ? WHERE chat_id = ?").run(
        JSON.stringify(customized),
        nextVersion,
        CHAT,
      )
    } else {
      initial.customPolicies = customized
      initial.configurationVersion = nextVersion
    }
    const reloaded = await store.loadOrCreateProfile(CHAT)
    expect(reloaded.configurationVersion).toBe(nextVersion)
    expect(reloaded.customPolicies).toEqual(customized)
  })

  it.each([
    "in-memory",
    "D1",
  ] as const)("keeps stored candidate and frozen snapshots unchanged during Friday policy migration (%s)", async (backend) => {
    const { db, d1 } = createD1TestDb()
    const store = backend === "D1" ? createMealPlanningStore(d1) : createInMemoryMealPlanningStore()
    const profile = await store.loadOrCreateProfile(CHAT)
    const legacyValue =
      "School-day meals are planned healthy and nutritious by default. Friday is the single scheduled exception: one indulgent treat (e.g., a sweeter breakfast, a richer dish, or a dessert) may appear that day. The treat never relaxes hard dietary exclusions, vegetarian school meals, the dry/packable snack rule, the school rule against biscuits/chips/junk in packed meals, the morning cook budget, or the prior-night-prep rules."
    const legacyPolicies = profile.customPolicies.map((policy) =>
      policy.id === "cheat-day" ? { ...policy, value: legacyValue } : policy,
    )
    if (backend === "D1") {
      db.prepare("UPDATE meal_profile SET custom_policies_json = ? WHERE chat_id = ?").run(
        JSON.stringify(legacyPolicies),
        CHAT,
      )
    } else {
      profile.customPolicies = legacyPolicies
    }
    const historicalCandidate = candidate({
      Mon: { breakfast: { dish: "poha", vegetarian: true, items: ["poha"], cookMinutes: 10, priorNightPrep: false } },
    })
    historicalCandidate.policyOutcomes["cheat-day"] = {
      outcome: "satisfied",
      rationale: "The rest of the week stayed healthy and nutritious.",
    }
    await createPlan(
      store,
      createInput({
        candidate: historicalCandidate,
        schedule: profile.schedule,
        establishedMealDefinitions: profile.profile.mealDefinitions ?? [],
      }),
    )
    const beforeMigration = await store.activePlan(CHAT)
    if (!beforeMigration) throw new Error("missing active legacy plan")
    const frozenSchedule = structuredClone(beforeMigration.plan.schedule)
    const frozenDefinitions = structuredClone(beforeMigration.plan.establishedMealDefinitions)
    const savedCandidate = structuredClone(beforeMigration.version.candidate)

    const upgraded = await store.loadOrCreateProfile(CHAT)
    expect(upgraded.customPolicies.find((policy) => policy.id === "cheat-day")?.value).toContain(
      "The household may plan one special treat on Friday",
    )
    const afterMigration = await store.activePlan(CHAT)
    expect(afterMigration?.plan.schedule).toEqual(frozenSchedule)
    expect(afterMigration?.plan.establishedMealDefinitions).toEqual(frozenDefinitions)
    expect(afterMigration?.version.candidate).toEqual(savedCandidate)
  })

  it("upgrades legacy built-in cooked snacks to the explicit half-day capability", () => {
    const legacy = {
      ...SEED_PROFILE,
      mealDefinitions: (SEED_PROFILE.mealDefinitions ?? []).map((definition) =>
        definition.name === "dosa"
          ? { ...definition, halfDaySnack: undefined, packedFood: { suitable: true, dry: false } }
          : definition,
      ),
    }
    const upgraded = upgradeLegacyHalfDaySnackDefinitions(legacy)
    expect(upgraded).not.toBe(legacy)
    expect(upgraded.mealDefinitions?.find((definition) => definition.name === "dosa")).toMatchObject({
      halfDaySnack: true,
      packedFood: { suitable: true, dry: true },
    })
  })

  it("seeds the initial household profile on first use and never reseeds", async () => {
    const store = createInMemoryMealPlanningStore()
    const profile = await store.loadOrCreateProfile(CHAT)
    expect(profile.chatId).toBe(CHAT)
    expect(profile.interactionGeneration).toBe(0)
    expect(profile.profile.dishRepertoire.length).toBeGreaterThan(0)
    expect(profile.customPolicies.map((policy) => policy.id)).toEqual([
      "snack-policy",
      "ingredient-naming",
      "relevant-variety",
      "nutrition-target-fruit",
      "nutrition-target-nuts",
      "school-rule",
      "cheat-day",
    ])
    expect(profile.schedule.days).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"])
    expect(profile.schedule.halfDays).toEqual(["Sat"])
    expect(profile.schedule.slots).toHaveLength(5)
    expect(profile.location).toBeNull()

    const again = await store.loadOrCreateProfile(CHAT)
    expect(again.profile).toBe(profile.profile)
    expect(again.interactionGeneration).toBe(0)
  })

  it("upgrades a stored schedule that predates recurring half days", async () => {
    const store = createInMemoryMealPlanningStore()
    const profile = await store.loadOrCreateProfile(CHAT)
    profile.schedule = { days: [...SEED_SCHEDULE.days], slots: [...SEED_SCHEDULE.slots] }
    expect((await store.loadOrCreateProfile(CHAT)).schedule.halfDays).toEqual(["Sat"])
    expect(upgradeLegacyMealSchedule({ ...SEED_SCHEDULE, halfDays: [] }).halfDays).toEqual([])
  })

  it.each([
    "in-memory",
    "D1",
  ] as const)("keeps feedback validation on the pinned plan schedule (%s)", async (backend) => {
    const { db, d1 } = createD1TestDb()
    const store = backend === "D1" ? createMealPlanningStore(d1) : createInMemoryMealPlanningStore()
    await store.loadOrCreateProfile(CHAT)
    const customSchedule = {
      days: ["Sun"],
      slots: [{ id: "morning-tea", name: "Morning tea", packed: true, dry: true, maxCookMinutes: null }],
    }
    await createPlan(
      store,
      createInput({
        schedule: customSchedule,
        candidate: candidate({
          Sun: {
            "morning-tea": { dish: "poha", vegetarian: true, items: ["poha"], cookMinutes: 10, priorNightPrep: false },
          },
        }),
      }),
    )
    if (backend === "D1") {
      db.prepare("UPDATE meal_profile SET schedule_json = ? WHERE chat_id = ?").run(JSON.stringify(SEED_SCHEDULE), CHAT)
    } else {
      ;(await store.loadOrCreateProfile(CHAT)).schedule = SEED_SCHEDULE
    }
    const accepted = await store.acceptFeedbackBatch({
      batchId: "pinned-schedule-batch",
      planId: "plan-1",
      chatId: CHAT,
      baseVersion: 1,
      workflowInstanceId: "instance-1",
      idempotencyKey: "pinned-schedule",
      items: [{ text: "Change morning tea", target: { kind: "cell", day: "Sun", slot: "morning-tea" } }],
    })
    expect(accepted).toMatchObject({ ok: true, batch: { items: [{ target: { day: "Sun", slot: "morning-tea" } }] } })
    expect((await store.activePlan(CHAT))?.plan.schedule.days).toEqual(["Sun"])
  })

  it("createActivePlan writes the plan, version 1, and generation 1; previousReplaced is false for the first plan", async () => {
    const store = await newStore()
    const result = await createPlan(store, createInput())
    expect(result.previousReplaced).toBe(false)
    expect(result.generation).toBe(1)
    expect(result.plan.planId).toBe("plan-1")
    expect(result.plan.status).toBe("active")
    expect(result.plan.currentVersion).toBe(1)
    expect(result.plan.instanceId).toBe("instance-1")
    expect(result.plan.weekEnd).toBe(WEEKS.weekEnd)
    expect(result.version.version).toBe(1)
    expect(result.version.requestKind).toBe("initial_plan")
    expect(result.version.baseVersion).toBeNull()
    expect(result.version.feedbackBatchId).toBeNull()

    const active = await store.activePlan(CHAT)
    expect(active?.plan.planId).toBe("plan-1")
    expect(active?.version.version).toBe(1)
  })

  it("a second create supersedes the first (serialize-and-supersede), bumping the generation exactly once per plan message", async () => {
    const store = await newStore()
    await createPlan(store, createInput())
    const second = await createPlan(store, createInput({ planId: "plan-2", instanceId: "instance-2" }))
    expect(second.previousReplaced).toBe(true)
    expect(second.generation).toBe(2)

    const active = await store.activePlan(CHAT)
    expect(active?.plan.planId).toBe("plan-2")
    expect(active?.plan.instanceId).toBe("instance-2")

    // The superseded plan is no longer promotable (feedback about it is discarded with it).
    const stale = await store.promotePlanVersion(promoteInput({ planId: "plan-1", baseVersion: 1 }))
    expect(stale).toEqual({ ok: false, reason: "stale" })

    // A different chat's first plan starts its own generation at 1.
    await store.loadOrCreateProfile("chat-2")
    const other = await createPlan(store, createInput({ planId: "plan-3", chatId: "chat-2" }))
    expect(other.generation).toBe(1)
  })

  it("a next-week create replaces the prior week's inventory and exceptions (weekly state does not leak)", async () => {
    const store = await newStore()
    await createPlan(
      store,
      createInput({ weeklyInventory: { items: [{ name: "poha", status: "available" as const }], notes: [] } }),
    )
    const next = await createPlan(
      store,
      createInput({
        planId: "plan-2",
        weekStart: "2999-09-14T00:00:00.000Z",
        weekEnd: "2999-09-19T23:59:59.000Z",
        weeklyInventory: { items: [], notes: [] },
      }),
    )
    expect(next.previousReplaced).toBe(true)
    const active = await store.activePlan(CHAT)
    expect(active?.plan.planId).toBe("plan-2")
    expect(active?.plan.weeklyInventory.items).toEqual([])
  })

  it("promotePlanVersion commits a revision: version N+1, current_version advance, generation bump, and the immutable submission batch linked from the new version", async () => {
    const store = await newStore()
    await createPlan(store, createInput())

    const inventory = {
      weeklyInventory: { items: [{ name: "poha", status: "available" as const }], notes: ["picked up poha"] },
      weeklyExceptions: { items: [] },
    }
    const batch = { batchId: "plan-1:v2", items: [{ id: "tg-42", text: "Tue lunch: less oily" }] }
    const result = await store.promotePlanVersion(promoteInput({ inventory, feedbackBatch: batch }))
    expect(result).toMatchObject({ ok: true, generation: 2 })
    if (!result.ok) return
    expect(result.version.version).toBe(2)
    expect(result.version.requestKind).toBe("revision")
    expect(result.version.baseVersion).toBe(1)
    expect(result.version.feedbackBatchId).toBe("plan-1:v2")

    const active = await store.activePlan(CHAT)
    expect(active?.plan.currentVersion).toBe(2)
    expect(active?.version.feedbackBatchId).toBe("plan-1:v2")
    expect(active?.plan.weeklyInventory.notes).toEqual(["picked up poha"])
  })

  it("persists per-version usage and sums it across the plan (cost tracking)", async () => {
    const store = await newStore()
    await createPlan(
      store,
      createInput({ usage: { inputTokens: 100, outputTokens: 20, model: "openai/gpt-5.6-luna" } }),
    )
    expect(await store.sumPlanUsage("plan-1")).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      byModel: [{ inputTokens: 100, outputTokens: 20, model: "openai/gpt-5.6-luna" }],
    })

    const promoted = await store.promotePlanVersion(
      promoteInput({ usage: { inputTokens: 40, outputTokens: 5, model: "openai/gpt-5.6-luna" } }),
    )
    expect(promoted.ok).toBe(true)
    expect(await store.sumPlanUsage("plan-1")).toEqual({
      inputTokens: 140,
      outputTokens: 25,
      byModel: [{ inputTokens: 140, outputTokens: 25, model: "openai/gpt-5.6-luna" }],
    })
    const active = await store.activePlan(CHAT)
    expect(active?.version.usage).toEqual({
      inputTokens: 40,
      outputTokens: 5,
      model: "openai/gpt-5.6-luna",
    })
  })

  it("sums complete reported version costs without repricing or adding classifier cost again", async () => {
    const store = await newStore()
    await createPlan(
      store,
      createInput({
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          model: "unknown/model",
          costUsd: 0.012,
        },
      }),
    )
    await store.promotePlanVersion(
      promoteInput({
        usage: {
          inputTokens: 40,
          outputTokens: 5,
          model: "unknown/model",
          costUsd: 0.023,
        },
      }),
    )
    const total = await store.sumPlanUsage("plan-1")
    expect(total?.byModel).toEqual([{ inputTokens: 140, outputTokens: 25, model: "unknown/model", costUsd: 0.035 }])
    expect(computeVersionCost(total?.byModel ?? []).totalCostUsd).toBeCloseTo(0.035)
  })

  it("keeps classifier supplements in the legacy pricing path when grouping in-memory versions", async () => {
    const store = await newStore()
    await createPlan(
      store,
      createInput({ usage: { inputTokens: 100, outputTokens: 20, model: "openai/gpt-5.6-luna" } }),
    )
    await store.promotePlanVersion(
      promoteInput({
        usage: {
          inputTokens: 50,
          outputTokens: 10,
          model: "openai/gpt-5.6-luna",
          costUsd: 0.004,
          costStatus: "legacy",
        },
      }),
    )
    const total = await store.sumPlanUsage("plan-1")
    expect(computeVersionCost(total?.byModel ?? []).totalCostUsd).toBeCloseTo(0.004066)
    expect(computeVersionCost(total?.byModel ?? []).costKind).toBe("estimated")
  })

  it("sumPlanUsage groups tokens by model so each version is priced at its own rate", async () => {
    const store = await newStore()
    await createPlan(
      store,
      createInput({ usage: { inputTokens: 100, outputTokens: 20, model: "openai/gpt-5.6-luna" } }),
    )
    await store.promotePlanVersion(
      promoteInput({ usage: { inputTokens: 40, outputTokens: 5, model: "deepseek-v4-flash" } }),
    )
    expect(await store.sumPlanUsage("plan-1")).toEqual({
      inputTokens: 140,
      outputTokens: 25,
      byModel: [
        { inputTokens: 40, outputTokens: 5, model: "deepseek-v4-flash" },
        { inputTokens: 100, outputTokens: 20, model: "openai/gpt-5.6-luna" },
      ],
    })
  })

  it("sumPlanUsage returns null and versions hydrate null usage when none recorded it (legacy rows)", async () => {
    const store = await newStore()
    await createPlan(store, createInput())
    await store.promotePlanVersion(promoteInput())
    expect(await store.sumPlanUsage("plan-1")).toBeNull()
    expect((await store.activePlan(CHAT))?.version.usage).toBeNull()
  })

  it("a stale promote changes nothing: no version row, generation unmoved, current_version unmoved, inventory unmoved, no feedback batch row", async () => {
    const store = await newStore()
    await createPlan(store, createInput({ weeklyInventory: { items: [], notes: ["original"] } }))
    const first = await store.promotePlanVersion(promoteInput())
    expect(first.ok).toBe(true)

    // Second call bases on version 1 again — the current version is already 2.
    const stale = await store.promotePlanVersion(
      promoteInput({
        baseVersion: 1,
        candidate: candidate({
          Tue: {
            breakfast: {
              dish: "dosa",
              vegetarian: true,
              items: ["rice", "urad dal"],
              cookMinutes: 15,
              priorNightPrep: false,
            },
          },
        }),
        inventory: {
          weeklyInventory: { items: [{ name: "dosa", status: "available" as const }], notes: ["stale write"] },
          weeklyExceptions: { items: [] },
        },
        feedbackBatch: { batchId: "plan-1:v2", items: [{ id: "tg-99", text: "should not land" }] },
      }),
    )
    expect(stale).toEqual({ ok: false, reason: "stale" })

    const active = await store.activePlan(CHAT)
    expect(active?.plan.currentVersion).toBe(2)
    expect(active?.plan.weeklyInventory.notes).toEqual(["original"])
    expect(active?.plan.weeklyExceptions.items).toEqual([])
    expect(active?.version.version).toBe(2)
    // Generation was bumped only by the successful promotion (create → 1, first promote → 2).
    const profile = await store.loadOrCreateProfile(CHAT)
    expect(profile.interactionGeneration).toBe(2)
  })

  it("a stale-base race (the winner already committed a newer version) resolves stale and leaves no extra version", async () => {
    const store = await newStore()
    await createPlan(store, createInput())
    const winner = await store.promotePlanVersion(
      promoteInput({ feedbackBatch: { batchId: "plan-1:v2", items: [{ id: "tg-1", text: "ok" }] } }),
    )
    expect(winner.ok).toBe(true)

    // Loser runs after the winner with the same base and the same computed newVersion.
    const loser = await store.promotePlanVersion(
      promoteInput({ feedbackBatch: { batchId: "plan-1:v2", items: [{ id: "tg-2", text: "late" }] } }),
    )
    expect(loser).toEqual({ ok: false, reason: "stale" })

    const active = await store.activePlan(CHAT)
    expect(active?.plan.currentVersion).toBe(2)
    expect(active?.version.version).toBe(2)
    const profile = await store.loadOrCreateProfile(CHAT)
    expect(profile.interactionGeneration).toBe(2)
  })

  it("a cross-chat promotion (plan A id + chat B) is stale and changes neither plan nor either generation", async () => {
    const store = createInMemoryMealPlanningStore()
    await store.loadOrCreateProfile(CHAT)
    await store.loadOrCreateProfile("chat-2")
    await createPlan(store, createInput())

    const cross = await store.promotePlanVersion(promoteInput({ chatId: "chat-2" }))
    expect(cross).toEqual({ ok: false, reason: "stale" })

    const active = await store.activePlan(CHAT)
    expect(active?.plan.currentVersion).toBe(1)
    expect(active?.version.version).toBe(1)
    expect((await store.loadOrCreateProfile(CHAT)).interactionGeneration).toBe(1)
    expect((await store.loadOrCreateProfile("chat-2")).interactionGeneration).toBe(0)
  })

  it("an injected batch failure rolls back the whole create: no new plan, previous active stays, generation unmoved", async () => {
    const backing: InMemoryMealPlanningBacking = {
      profiles: new Map(),
      plans: new Map(),
      versions: new Map(),
      batches: new Map(),
    }
    const store = await newStore(backing)
    await createPlan(store, createInput())

    const failing = createInMemoryMealPlanningStore({ backing, failNextOn: "createActivePlan" })
    await expect(createPlan(failing, createInput({ planId: "plan-2", instanceId: "instance-2" }))).rejects.toThrow(
      "injected batch failure",
    )

    const active = await failing.activePlan(CHAT)
    expect(active?.plan.planId).toBe("plan-1")
    expect(active?.version.version).toBe(1)
    expect(await failing.listPlanHistory(CHAT)).toMatchObject([{ plan: { planId: "plan-1", status: "active" } }])
    const profile = await failing.loadOrCreateProfile(CHAT)
    expect(profile.interactionGeneration).toBe(1)
  })

  it("an injected batch failure rolls back the whole promote: no version row, current_version and generation unmoved", async () => {
    const backing: InMemoryMealPlanningBacking = {
      profiles: new Map(),
      plans: new Map(),
      versions: new Map(),
      batches: new Map(),
    }
    const store = await newStore(backing)
    await createPlan(store, createInput())

    const failing = createInMemoryMealPlanningStore({ backing, failNextOn: "promotePlanVersion" })
    await expect(
      failing.promotePlanVersion(
        promoteInput({ feedbackBatch: { batchId: "plan-1:v2", items: [{ id: "tg-1", text: "x" }] } }),
      ),
    ).rejects.toThrow("injected batch failure")

    const active = await failing.activePlan(CHAT)
    expect(active?.plan.currentVersion).toBe(1)
    expect(active?.version.version).toBe(1)
    const profile = await failing.loadOrCreateProfile(CHAT)
    expect(profile.interactionGeneration).toBe(1)
  })

  it("versions are insert-only: a later promotion never mutates an earlier version record", async () => {
    const store = await newStore()
    const created = await createPlan(store, createInput())
    const v1 = { ...created.version }
    await store.promotePlanVersion(promoteInput())
    expect(created.version.version).toBe(1)
    expect(created.version.candidate).toEqual(v1.candidate)
  })

  it("a fresh store instance over the same backing reads the active plan (restart survival)", async () => {
    const backing: InMemoryMealPlanningBacking = {
      profiles: new Map(),
      plans: new Map(),
      versions: new Map(),
      batches: new Map(),
    }
    const first = await newStore(backing)
    await createPlan(first, createInput())

    const restarted = createInMemoryMealPlanningStore({ backing })
    const active = await restarted.activePlan(CHAT)
    expect(active?.plan.planId).toBe("plan-1")
    expect(active?.plan.currentVersion).toBe(1)
    const profile = await restarted.loadOrCreateProfile(CHAT)
    expect(profile.interactionGeneration).toBe(1)
  })

  it("activePlan returns null when no plan exists for the chat", async () => {
    const store = createInMemoryMealPlanningStore()
    expect(await store.activePlan("chat-nowhere")).toBeNull()
  })

  it("createActivePlan fails when the profile row is missing, never returning a NaN generation", async () => {
    const store = createInMemoryMealPlanningStore()
    await expect(createPlan(store, createInput())).rejects.toThrow("meal_profile row missing for chat chat-1")
    expect(await store.activePlan(CHAT)).toBeNull()
  })
})

describe("meal-planning store type exports", () => {
  it("exposes a MealPlanningStore-typed factory", () => {
    const store: MealPlanningStore = createInMemoryMealPlanningStore()
    expect(typeof store.createActivePlan).toBe("function")
    expect(typeof store.promotePlanVersion).toBe("function")
    expect(typeof store.activePlan).toBe("function")
  })
})

// Production-D1-level tests: run the store's real SQL against an in-memory
// SQLite database (node:sqlite) with the migration applied, via the shared
// D1Database-shaped adapter (see ./d1-test-db.ts). This exercises the exact
// statements the D1 implementation binds, including the atomic
// missing-profile paths.

function createD1Store(): { store: MealPlanningStore; db: DatabaseSync } {
  const { db, d1 } = createD1TestDb()
  return { store: createMealPlanningStore(d1), db }
}

it.each([
  ["in-memory", () => createInMemoryMealPlanningStore()],
  ["D1", () => createD1Store().store],
])("%s selects the latest plan for an exact week and skips a week off", async (_name, makeStore) => {
  const store = makeStore()
  await store.loadOrCreateProfile(CHAT)
  const earlier = "2999-09-14T00:00:00.000Z"
  const current = "2026-09-21T00:00:00.000Z"
  expect(await store.latestPlanForWeek(CHAT, earlier)).toBeNull()
  await createPlan(store, createInput({ planId: "plan-1" }))
  await createPlan(store, createInput({ planId: "plan-2", weekStart: earlier }))
  await createPlan(store, createInput({ planId: "plan-3", weekStart: earlier }))
  await createPlan(store, createInput({ planId: "plan-4", weekStart: current }))
  expect((await store.latestPlanForWeek(CHAT, earlier))?.plan.planId).toBe("plan-3")
  expect((await store.latestPlanForWeek(CHAT, WEEKS.weekStart))?.plan.planId).toBe("plan-1")
  expect((await store.latestPlanForWeek(CHAT, current))?.plan.planId).toBe("plan-4")
  expect(await store.latestPlanForWeek(CHAT, "2026-09-28T00:00:00.000Z")).toBeNull()
})

it.each([
  ["in-memory", () => createInMemoryMealPlanningStore()],
  ["D1", () => createD1Store().store],
])("%s returns the current version of a replaced plan from the exact prior week", async (_name, makeStore) => {
  const store = makeStore()
  await store.loadOrCreateProfile(CHAT)
  await createPlan(store, createInput({ planId: "prior-week-plan" }))
  const promoted = await store.promotePlanVersion(promoteInput({ planId: "prior-week-plan", baseVersion: 1 }))
  expect(promoted.ok).toBe(true)
  await createPlan(store, createInput({ planId: "current-week-plan", weekStart: "2999-09-14T00:00:00.000Z" }))
  expect(await store.latestPlanForWeek(CHAT, WEEKS.weekStart)).toMatchObject({
    plan: { planId: "prior-week-plan", status: "replaced", currentVersion: 2 },
    version: { version: 2, candidate: { grid: { Mon: { breakfast: { dish: "poha" } } } } },
  })
})

describe.each([
  ["in-memory", () => createInMemoryMealPlanningStore()],
  ["D1", () => createD1Store().store],
])("%s cost validation", (_name, makeStore) => {
  it.each([0, 0.02])("rejects unavailable cost %s before mutation", async (costUsd) => {
    const store = makeStore()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    const usage = { inputTokens: 1, outputTokens: 1, model: "test", costStatus: "unavailable" as const, costUsd }
    await expect(createPlan(store, createInput({ planId: "invalid", usage }))).rejects.toThrow(
      /unavailable usage cost requires/,
    )
    expect((await store.activePlan(CHAT))?.plan.planId).toBe("plan-1")
    await expect(store.promotePlanVersion(promoteInput({ usage }))).rejects.toThrow(/unavailable usage cost requires/)
    expect((await store.activePlan(CHAT))?.plan.currentVersion).toBe(1)
    expect(await store.sumPlanUsage("plan-1")).toBeNull()
  })

  it.each([
    ["unavailable", null],
    ["reported", 0],
    ["reported", 0.02],
  ] as const)("accepts %s cost %s", async (costStatus, costUsd) => {
    const store = makeStore()
    await store.loadOrCreateProfile(CHAT)
    const usage = { inputTokens: 1, outputTokens: 1, model: "test", costStatus, costUsd }
    await createPlan(store, createInput({ usage }))
    expect(await store.promotePlanVersion(promoteInput({ usage }))).toMatchObject({ ok: true })
    expect((await store.activePlan(CHAT))?.version.usage).toMatchObject({ costUsd })
  })

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
  ])("rejects invalid legacy cost %s before creating or promoting", async (costUsd) => {
    const store = makeStore()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    const usage = { inputTokens: 1, outputTokens: 1, model: "test", costStatus: "legacy" as const, costUsd }
    await expect(createPlan(store, createInput({ planId: "invalid", usage }))).rejects.toThrow(
      /legacy usage cost requires/,
    )
    expect((await store.activePlan(CHAT))?.plan.planId).toBe("plan-1")
    await expect(store.promotePlanVersion(promoteInput({ usage }))).rejects.toThrow(/legacy usage cost requires/)
    expect((await store.activePlan(CHAT))?.plan.currentVersion).toBe(1)
    expect(await store.sumPlanUsage("plan-1")).toBeNull()
  })

  it.each([undefined, null, 0, 0.004])("accepts legacy cost %s when creating and promoting", async (costUsd) => {
    const store = makeStore()
    await store.loadOrCreateProfile(CHAT)
    const usage = {
      inputTokens: 1,
      outputTokens: 1,
      model: "test",
      costStatus: "legacy" as const,
      ...(costUsd === undefined ? {} : { costUsd }),
    }
    await createPlan(store, createInput({ usage }))
    expect((await store.activePlan(CHAT))?.version.usage?.costUsd ?? 0).toBe(costUsd ?? 0)
    expect(await store.promotePlanVersion(promoteInput({ usage }))).toMatchObject({ ok: true })
    expect((await store.activePlan(CHAT))?.plan.currentVersion).toBe(2)
    expect((await store.activePlan(CHAT))?.version.usage?.costUsd ?? 0).toBe(costUsd ?? 0)
    expect((await store.sumPlanUsage("plan-1"))?.byModel[0]?.costUsd ?? 0).toBe((costUsd ?? 0) * 2)
  })

  it.each([
    undefined,
    null,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -1,
  ])("rejects invalid reported cost %s before creating or promoting", async (costUsd) => {
    const store = makeStore()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    const usage = { inputTokens: 1, outputTokens: 1, model: "test", costStatus: "reported" as const, costUsd }
    await expect(createPlan(store, createInput({ planId: "invalid", usage }))).rejects.toThrow(
      /reported usage cost requires/,
    )
    expect((await store.activePlan(CHAT))?.plan.planId).toBe("plan-1")
    await expect(store.promotePlanVersion(promoteInput({ usage }))).rejects.toThrow(/reported usage cost requires/)
    expect((await store.activePlan(CHAT))?.plan.currentVersion).toBe(1)
    expect(await store.sumPlanUsage("plan-1")).toBeNull()
  })
  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -1,
  ])("rejects invalid inferred reported cost %s before creating or promoting", async (costUsd) => {
    const store = makeStore()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    const usage = { inputTokens: 1, outputTokens: 1, model: "test", costUsd }
    await expect(createPlan(store, createInput({ planId: "invalid", usage }))).rejects.toThrow(
      /reported usage cost requires/,
    )
    expect((await store.activePlan(CHAT))?.plan.planId).toBe("plan-1")
    await expect(store.promotePlanVersion(promoteInput({ usage }))).rejects.toThrow(/reported usage cost requires/)
    expect((await store.activePlan(CHAT))?.plan.currentVersion).toBe(1)
    expect(await store.sumPlanUsage("plan-1")).toBeNull()
  })
})

describe("createMealPlanningStore (D1, real SQL)", () => {
  it.each([
    ["in-memory", () => createInMemoryMealPlanningStore()],
    ["D1", () => createD1Store().store],
  ])("%s freezes version approval, policy, rejection, and replacement evidence", async (_name, makeStore) => {
    const store = makeStore()
    await store.loadOrCreateProfile(CHAT)
    const provisionalMealDefinitions = [
      {
        id: "provisional-a",
        name: "New poha",
        principalIngredients: ["poha"],
        vegetarian: true as const,
        suitableSlots: ["breakfast"],
        packedFood: { suitable: true, dry: false },
        typicalCookMinutes: 10,
        priorNightPrep: "none" as const,
        requiredIngredients: ["poha"],
        optionalIngredients: [],
        status: "provisional" as const,
      },
      {
        id: "provisional-b",
        name: "New idli",
        principalIngredients: ["rice"],
        vegetarian: true as const,
        suitableSlots: ["breakfast"],
        packedFood: { suitable: true, dry: false },
        typicalCookMinutes: 10,
        priorNightPrep: "none" as const,
        requiredIngredients: ["rice"],
        optionalIngredients: [],
        status: "provisional" as const,
      },
    ]
    const created = await createPlan(store, createInput({ allowNewFoodsSnapshot: false, provisionalMealDefinitions }))
    expect(created.version.allowNewFoodsSnapshot).toBe(false)
    expect(created.plan.approvedVersion).toBe(1)
    expect(
      await store.rejectPlanDishes({
        chatId: CHAT,
        planId: "plan-1",
        version: 1,
        mealIds: ["provisional-a", "provisional-b"],
      }),
    ).toBe(true)
    expect(
      await store.rejectPlanDishes({
        chatId: CHAT,
        planId: "plan-1",
        version: 1,
        mealIds: ["provisional-a"],
      }),
    ).toBe(true)
    expect(
      await store.decidePlanVersion({
        chatId: CHAT,
        planId: "plan-1",
        version: 1,
        action: "reject",
      }),
    ).toBe(true)
    expect(
      await store.decidePlanVersion({
        chatId: CHAT,
        planId: "plan-1",
        version: 1,
        action: "accept",
      }),
    ).toBe(false)
    const state = await store.activePlan(CHAT)
    expect(state?.plan).toMatchObject({
      approvedVersion: null,
      rejectedVersion: 1,
      rejectedMealIds: ["provisional-a", "provisional-b"],
    })
    expect(
      await store.decidePlanVersion({
        chatId: CHAT,
        planId: "plan-1",
        version: 1,
        action: "accept",
      }),
    ).toBe(false)
    expect(
      await store.rejectPlanDishes({
        chatId: CHAT,
        planId: "plan-1",
        version: 1,
        mealIds: ["late"],
      }),
    ).toBe(false)
    await createPlan(store, createInput({ planId: "plan-2", weekStart: "2999-09-14T00:00:00.000Z" }))
    expect((await store.latestPlanForWeek(CHAT, WEEKS.weekStart))?.plan).toMatchObject({
      status: "replaced",
      replacedAt: expect.any(String),
    })
  })

  it.each([
    ["in-memory", () => createInMemoryMealPlanningStore()],
    ["D1", () => createD1Store().store],
  ])("%s invalidates approval on revision and rejects a revision committed after week_end", async (_name, makeStore) => {
    const store = makeStore()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    const promoted = await store.promotePlanVersion(promoteInput({ allowNewFoodsSnapshot: true }))
    expect(promoted.ok).toBe(true)
    const current = await store.activePlan(CHAT)
    expect(current?.plan).toMatchObject({ currentVersion: 2, approvedVersion: null, rejectedVersion: null })
    expect(current?.version.allowNewFoodsSnapshot).toBe(true)
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date("2998-09-10T00:00:00.000Z"))
      const lateStore = _name === "D1" ? createMealPlanningStore(createClockedD1TestDb().d1) : makeStore()
      await lateStore.loadOrCreateProfile(CHAT)
      await createPlan(lateStore, createInput())
      vi.setSystemTime(new Date(WEEKS.weekEnd))
      expect(await lateStore.promotePlanVersion(promoteInput())).toEqual({ ok: false, reason: "stale" })
      expect(await lateStore.decidePlanVersion({ chatId: CHAT, planId: "plan-1", version: 1, action: "reject" })).toBe(
        false,
      )
      expect((await lateStore.activePlan(CHAT))?.plan).toMatchObject({ currentVersion: 1, approvedVersion: 1 })
    } finally {
      vi.useRealTimers()
    }
  })

  it("cleans expired settings launches when creating a new live launch", async () => {
    const { d1, db } = createD1TestDb()
    const store = createMealPlanningStore(d1)
    const expired = new Date(Date.now() - 1_000).toISOString()
    await store.createMiniAppSettingsLaunch({
      tokenHash: "expired-settings-launch",
      telegramUserId: "parent-1",
      chatId: CHAT,
      expiresAt: expired,
      createdAt: expired,
    })
    await store.createMiniAppSettingsLaunch({
      tokenHash: "current-settings-launch",
      telegramUserId: "parent-1",
      chatId: CHAT,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    expect(
      d1Count(
        db,
        "SELECT count(*) AS count FROM mini_app_settings_launch WHERE token_hash = ?",
        "expired-settings-launch",
      ),
    ).toBe(0)
    expect(
      d1Count(
        db,
        "SELECT count(*) AS count FROM mini_app_settings_launch WHERE token_hash = ?",
        "current-settings-launch",
      ),
    ).toBe(1)
  })

  it("returns its committed save even when a later save wins before the response", async () => {
    const { d1 } = createD1TestDb()
    const originalPrepare = d1.prepare.bind(d1)
    let blockNextUpdate = true
    let signalEntered: () => void = () => {}
    let releaseUpdate: () => void = () => {}
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseUpdate = resolve
    })
    const delayedD1 = {
      ...d1,
      prepare(sql: string) {
        const prepared = originalPrepare(sql)
        return {
          bind(...values: Array<string | number | null>) {
            const statement = prepared.bind(...values)
            if (!sql.includes("RETURNING chat_id, profile_json")) return statement
            return {
              ...statement,
              first: async () => {
                const committed = await statement.first()
                if (blockNextUpdate) {
                  blockNextUpdate = false
                  signalEntered()
                  await gate
                }
                return committed
              },
            }
          },
        }
      },
    } as unknown as D1Database
    const store = createMealPlanningStore(delayedD1)
    const original = await store.loadOrCreateProfile(CHAT)
    const firstProfile = { ...original.profile, dietaryExclusions: [...original.profile.dietaryExclusions, "sesame"] }
    const firstSave = store.saveMealProfileConfiguration({
      chatId: CHAT,
      expectedVersion: original.configurationVersion,
      profile: firstProfile,
      customPolicies: original.customPolicies,
      schedule: original.schedule,
      location: null,
    })
    await entered
    const committed = await store.loadOrCreateProfile(CHAT)
    const laterProfile = {
      ...committed.profile,
      dietaryExclusions: [...committed.profile.dietaryExclusions, "mustard"],
    }
    const laterSave = await store.saveMealProfileConfiguration({
      chatId: CHAT,
      expectedVersion: committed.configurationVersion,
      profile: laterProfile,
      customPolicies: committed.customPolicies,
      schedule: committed.schedule,
      location: null,
    })
    expect(laterSave.ok).toBe(true)
    releaseUpdate()
    const firstResult = await firstSave
    expect(firstResult.ok).toBe(true)
    if (firstResult.ok) {
      expect(firstResult.profile.configurationVersion).toBe(original.configurationVersion + 1)
      expect(firstResult.profile.profile.dietaryExclusions).toContain("sesame")
      expect(firstResult.profile.profile.dietaryExclusions).not.toContain("mustard")
    }
    expect((await store.loadOrCreateProfile(CHAT)).profile.dietaryExclusions).toContain("mustard")
  })

  it("does not let delayed legacy hydration overwrite a concurrent configuration save", async () => {
    const { db, d1 } = createD1TestDb()
    const originalPrepare = d1.prepare.bind(d1)
    let blockNextHydration = true
    let signalEntered: () => void = () => {}
    let releaseHydration: () => void = () => {}
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseHydration = resolve
    })
    const delayedD1 = {
      ...d1,
      prepare(sql: string) {
        const prepared = originalPrepare(sql)
        return {
          bind(...values: Array<string | number | null>) {
            const statement = prepared.bind(...values)
            if (
              !sql.includes("version = version + 1") ||
              !sql.includes("SET profile_json = ?, custom_policies_json = ?, schedule_json = ?") ||
              sql.includes("AND NOT EXISTS")
            )
              return statement
            return {
              ...statement,
              run: async () => {
                if (blockNextHydration) {
                  blockNextHydration = false
                  signalEntered()
                  await gate
                }
                return statement.run()
              },
            }
          },
        }
      },
    } as unknown as D1Database
    const seeded = await createMealPlanningStore(d1).loadOrCreateProfile(CHAT)
    const legacyProfile = {
      ...seeded.profile,
      mealDefinitions: seeded.profile.mealDefinitions?.map(
        ({ halfDaySnack: _snack, packedFood: _packed, ...definition }) => definition,
      ),
    }
    const legacySchedule = {
      days: [...seeded.schedule.days],
      halfDays: [...(seeded.schedule.halfDays ?? [])],
      slots: seeded.schedule.slots.map(({ halfDayBehavior: _behavior, ...slot }) => slot),
    }
    const legacyPolicies = seeded.customPolicies.map((policy) =>
      policy.id === "cheat-day"
        ? {
            ...policy,
            value:
              "School-day meals are planned healthy and nutritious by default. Friday is the single scheduled exception: one indulgent treat (e.g., a sweeter breakfast, a richer dish, or a dessert) may appear that day. The treat never relaxes hard dietary exclusions, vegetarian school meals, the dry/packable snack rule, the school rule against biscuits/chips/junk in packed meals, the morning cook budget, or the prior-night-prep rules.",
          }
        : policy,
    )
    db.prepare(
      "UPDATE meal_profile SET profile_json = ?, custom_policies_json = ?, schedule_json = ?, version = 1 WHERE chat_id = ?",
    ).run(JSON.stringify(legacyProfile), JSON.stringify(legacyPolicies), JSON.stringify(legacySchedule), CHAT)
    const store = createMealPlanningStore(delayedD1)

    const delayedHydration = store.loadOrCreateProfile(CHAT)
    await entered
    const concurrentBase = await store.loadOrCreateProfile(CHAT)
    const winningProfile = {
      ...concurrentBase.profile,
      dietaryExclusions: [...concurrentBase.profile.dietaryExclusions, "sesame"],
    }
    const winningPolicies = concurrentBase.customPolicies.map((policy) =>
      policy.id === "cheat-day" ? { ...policy, value: "Keep the concurrent Friday preference" } : policy,
    )
    const saved = await store.saveMealProfileConfiguration({
      chatId: CHAT,
      expectedVersion: concurrentBase.configurationVersion,
      profile: winningProfile,
      customPolicies: winningPolicies,
      schedule: concurrentBase.schedule,
      location: { country: "India", city: "Bengaluru" },
    })
    expect(saved.ok).toBe(true)
    releaseHydration()
    const hydratedCaller = await delayedHydration
    expect(hydratedCaller.profile.dietaryExclusions).toContain("sesame")
    expect(hydratedCaller.customPolicies.find((policy) => policy.id === "cheat-day")?.value).toBe(
      "Keep the concurrent Friday preference",
    )
    expect(hydratedCaller.location).toEqual({ country: "India", city: "Bengaluru" })
    expect(hydratedCaller.configurationVersion).toBe(concurrentBase.configurationVersion + 1)
    const persisted = JSON.parse(
      String(
        (db.prepare("SELECT profile_json FROM meal_profile WHERE chat_id = ?").get(CHAT) as { profile_json: string })
          .profile_json,
      ),
    ) as { dietaryExclusions: string[] }
    expect(persisted.dietaryExclusions).toContain("sesame")
  })

  it("persists the recurring Saturday rule when loading an existing profile", async () => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    const legacy = { days: SEED_SCHEDULE.days, slots: SEED_SCHEDULE.slots }
    db.prepare("UPDATE meal_profile SET schedule_json = ? WHERE chat_id = ?").run(JSON.stringify(legacy), CHAT)
    expect((await store.loadOrCreateProfile(CHAT)).schedule.halfDays).toEqual(["Sat"])
    const row = db.prepare("SELECT schedule_json FROM meal_profile WHERE chat_id = ?").get(CHAT) as {
      schedule_json: string
    }
    expect(JSON.parse(row.schedule_json).halfDays).toEqual(["Sat"])
  })

  it("backfills normalized schedule and established-meal snapshots for active and historical plans", async () => {
    const { store, db } = createD1Store()
    const profile = await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput({ planId: "legacy-active" }))
    await createPlan(
      store,
      createInput({
        planId: "legacy-history",
        instanceId: "history-instance",
        generationId: "history-generation",
        weekStart: "2999-09-14T00:00:00.000Z",
        weekEnd: "2999-09-19T23:59:59.000Z",
      }),
    )
    const legacySchedule = {
      days: ["Mon", "Sat", "Sun"],
      slots: SEED_SCHEDULE.slots.map(({ halfDayBehavior: _behavior, ...slot }) => slot),
    }
    const legacyProfile = {
      ...profile.profile,
      mealDefinitions: (profile.profile.mealDefinitions ?? []).map((definition, index) =>
        index === 0 ? { ...definition, suitableSlots: ["custom-tea"] } : definition,
      ),
    }
    db.prepare("UPDATE meal_profile SET schedule_json = ?, profile_json = ? WHERE chat_id = ?").run(
      JSON.stringify(legacySchedule),
      JSON.stringify(legacyProfile),
      CHAT,
    )
    db.prepare(
      "UPDATE meal_plan SET schedule_json = NULL, established_meal_definitions_json = NULL WHERE chat_id = ?",
    ).run(CHAT)

    const normalized = await store.loadOrCreateProfile(CHAT)
    expect(normalized.schedule.halfDays).toEqual(["Sat"])
    expect(
      (await store.activePlan(CHAT))?.plan.schedule.slots.find((slot) => slot.id === "snack1")?.halfDayBehavior,
    ).toEqual({ action: "quick", maxCookMinutes: 20 })
    const historical = await store.planById(CHAT, "legacy-active")
    expect(historical?.plan.schedule.days).toEqual(["Mon", "Sat", "Sun"])
    expect(historical?.plan.establishedMealDefinitions[0]?.suitableSlots).toEqual(["custom-tea"])

    db.prepare("UPDATE meal_profile SET schedule_json = ? WHERE chat_id = ?").run(
      JSON.stringify({
        days: ["Sun"],
        slots: [{ id: "new-slot", name: "New", packed: false, dry: false, maxCookMinutes: null }],
      }),
      CHAT,
    )
    expect((await store.activePlan(CHAT))?.plan.schedule.days).toEqual(["Mon", "Sat", "Sun"])
    expect((await store.planById(CHAT, "legacy-active"))?.plan.schedule.days).toEqual(["Mon", "Sat", "Sun"])
  })

  it("runs the migration and the happy path: seed → create v1 → promote v2 with batch → activePlan", async () => {
    const { store, db } = createD1Store()
    const profile = await store.loadOrCreateProfile(CHAT)
    expect(profile.interactionGeneration).toBe(0)
    expect(profile.customPolicies).toHaveLength(7)

    const created = await createPlan(store, createInput())
    expect(created.generation).toBe(1)
    expect(created.previousReplaced).toBe(false)

    const promoted = await store.promotePlanVersion(
      promoteInput({ feedbackBatch: { batchId: "plan-1:v2", items: [{ id: "tg-42", text: "Tue lunch: less oily" }] } }),
    )
    expect(promoted).toMatchObject({ ok: true, generation: 2 })
    if (!promoted.ok) return

    const active = await store.activePlan(CHAT)
    expect(active?.plan.currentVersion).toBe(2)
    expect(active?.version.version).toBe(2)
    expect(active?.version.feedbackBatchId).toBe("plan-1:v2")
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(2)
    expect(d1Count(db, "SELECT count(*) AS count FROM feedback_batch")).toBe(1)
  })

  it("persists usage columns through D1, sums them, and reads a null usage row back as null", async () => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    const created = await createPlan(
      store,
      createInput({ usage: { inputTokens: 200, outputTokens: 30, model: "openai/gpt-5.6-luna" } }),
    )
    expect(created.version.usage).toEqual({
      inputTokens: 200,
      outputTokens: 30,
      model: "openai/gpt-5.6-luna",
    })
    expect(await store.sumPlanUsage("plan-1")).toEqual({
      inputTokens: 200,
      outputTokens: 30,
      byModel: [{ inputTokens: 200, outputTokens: 30, model: "openai/gpt-5.6-luna" }],
    })
    expect(d1Scalar(db, "SELECT usage_model FROM meal_plan_version WHERE plan_id = ? AND version = 1", "plan-1")).toBe(
      "openai/gpt-5.6-luna",
    )

    const promoted = await store.promotePlanVersion(
      promoteInput({
        usage: {
          inputTokens: 50,
          outputTokens: 10,
          model: "openai/gpt-5.6-luna",
          costUsd: 0.004,
          costStatus: "legacy",
        },
      }),
    )
    expect(promoted.ok).toBe(true)
    expect(await store.sumPlanUsage("plan-1")).toEqual({
      inputTokens: 250,
      outputTokens: 40,
      byModel: [
        { inputTokens: 250, outputTokens: 40, model: "openai/gpt-5.6-luna", costUsd: 0.004, costStatus: "legacy" },
      ],
    })
    expect(
      d1Scalar(db, "SELECT cost_usd FROM meal_plan_version WHERE plan_id = ? AND version = 2", "plan-1"),
    ).toBeCloseTo(0.004)
    const active = await store.activePlan(CHAT)
    expect(active?.version.usage).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      model: "openai/gpt-5.6-luna",
      costUsd: 0.004,
      costStatus: "legacy",
    })
  })

  it("migrates legacy classifier charges and prior reported rows into one cost column", async () => {
    const { db, d1 } = createD1TestDb("0005_openrouter_reported_cost.sql")
    const store = createMealPlanningStore(d1)
    db.prepare(`INSERT INTO meal_plan (plan_id, chat_id, week_start, week_end, timezone,
      instance_id, status, current_version, created_at, updated_at)
      VALUES ('plan-1', ?, ?, ?, 'Asia/Kolkata', 'instance-1', 'active', 3, 'now', 'now')`).run(
      CHAT,
      WEEKS.weekStart,
      WEEKS.weekEnd,
    )
    const insert = db.prepare(`INSERT INTO meal_plan_version (plan_id, version, candidate_json,
      evaluation_json, request_kind, created_at, usage_input_tokens, usage_output_tokens, usage_model,
      decisions_cost_usd, usage_reported_cost_usd, usage_reported_cost_status)
      VALUES ('plan-1', ?, '{}', '{}', 'initial_plan', 'now', 100, 20, 'openai/gpt-5.6-luna', ?, ?, ?)`)
    insert.run(1, 0.002, null, "legacy")
    insert.run(2, 0.003, 0.01, "reported")
    insert.run(3, 0.004, null, "unavailable")
    db.exec(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "../../migrations/0006_unified_version_cost.sql"),
        "utf8",
      ),
    )
    db.exec(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "../../migrations/0007_meal_plan_schedule_snapshot.sql"),
        "utf8",
      ),
    )
    await store.loadOrCreateProfile(CHAT)
    expect(db.prepare("SELECT cost_usd, cost_status FROM meal_plan_version ORDER BY version").all()).toEqual([
      { cost_usd: 0.002, cost_status: "legacy" },
      { cost_usd: 0.013000000000000001, cost_status: "reported" },
      { cost_usd: null, cost_status: "unavailable" },
    ])
    const columns = db
      .prepare("PRAGMA table_info(meal_plan_version)")
      .all()
      .map((row) => row.name)
    expect(columns).toContain("decisions_cost_usd")
    expect(columns).toContain("usage_reported_cost_usd")
    expect(columns).toContain("usage_reported_cost_status")
    // The previous Worker can still insert/read/update its schema after 0006.
    insert.run(4, 0.005, 0.02, "reported")
    expect(
      db.prepare("SELECT cost_usd, cost_status, decisions_cost_usd FROM meal_plan_version WHERE version = 4").get(),
    ).toEqual({ cost_usd: 0.025, cost_status: "reported", decisions_cost_usd: 0.005 })
    db.prepare("UPDATE meal_plan_version SET decisions_cost_usd = 0.01 WHERE version = 4").run()
    expect(d1Scalar(db, "SELECT cost_usd FROM meal_plan_version WHERE version = 4")).toBeCloseTo(0.03)
    insert.run(5, 0.006, null, "legacy")
    expect(db.prepare("SELECT cost_usd, cost_status FROM meal_plan_version WHERE version = 5").get()).toEqual({
      cost_usd: 0.006,
      cost_status: "legacy",
    })
    insert.run(6, 0.007, null, "unavailable")
    expect(db.prepare("SELECT cost_usd, cost_status FROM meal_plan_version WHERE version = 6").get()).toEqual({
      cost_usd: null,
      cost_status: "unavailable",
    })
    db.prepare("DELETE FROM meal_plan_version WHERE version >= 4").run()
    const total = await store.sumPlanUsage("plan-1")
    expect(computeVersionCost(total?.byModel ?? []).totalCostUsd).toBeNull()
    db.prepare("DELETE FROM meal_plan_version WHERE version = 3").run()
    const available = await store.sumPlanUsage("plan-1")
    expect(computeVersionCost(available?.byModel ?? []).totalCostUsd).toBeCloseTo(0.015044)
    expect(computeVersionCost(available?.byModel ?? []).costKind).toBe("estimated")
  })

  it("round-trips reported, unavailable, and legacy cost states through D1 and counts decisions cost once", async () => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(
      store,
      createInput({
        usage: {
          inputTokens: 200,
          outputTokens: 30,
          model: "openai/gpt-5.6-luna",
          costUsd: 0.014,
          costStatus: "reported",
        },
      }),
    )
    const unavailable = await store.promotePlanVersion(
      promoteInput({
        baseVersion: 1,
        usage: {
          inputTokens: 50,
          outputTokens: 10,
          model: "openai/gpt-5.6-luna",
          costUsd: null,
        },
      }),
    )
    expect(unavailable.ok).toBe(true)
    const legacy = await store.promotePlanVersion(
      promoteInput({
        baseVersion: 2,
        usage: {
          inputTokens: 25,
          outputTokens: 5,
          model: "openai/gpt-5.6-luna",
          costUsd: 0.004,
          costStatus: "legacy",
        },
      }),
    )
    expect(legacy.ok).toBe(true)

    expect(d1Scalar(db, "SELECT cost_status FROM meal_plan_version WHERE plan_id = ? AND version = 1", "plan-1")).toBe(
      "reported",
    )
    expect(d1Scalar(db, "SELECT cost_status FROM meal_plan_version WHERE plan_id = ? AND version = 2", "plan-1")).toBe(
      "unavailable",
    )
    // Omitting the new columns has the same default state as a pre-migration row.
    db.prepare("UPDATE meal_plan_version SET cost_status = 'legacy' WHERE plan_id = ? AND version = 3").run("plan-1")

    const active = await store.activePlan(CHAT)
    expect(active?.version.usage).toMatchObject({ inputTokens: 25, outputTokens: 5, model: "openai/gpt-5.6-luna" })
    expect(active?.version.usage?.costUsd).toBe(0.004)
    const total = await store.sumPlanUsage("plan-1")
    expect(total).toMatchObject({
      inputTokens: 275,
      outputTokens: 45,
      byModel: [
        { inputTokens: 25, outputTokens: 5, model: "openai/gpt-5.6-luna", costUsd: 0.004, costStatus: "legacy" },
        { inputTokens: 200, outputTokens: 30, model: "openai/gpt-5.6-luna", costUsd: 0.014 },
        { inputTokens: 50, outputTokens: 10, model: "openai/gpt-5.6-luna", costUsd: null },
      ],
    })
    expect(computeVersionCost(total?.byModel ?? []).totalCostUsd).toBeNull()
  })

  it("a legacy version persisted without usage hydrates null and does not skew the sum", async () => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    const created = await createPlan(store, createInput())
    expect(created.version.usage).toBeNull()
    expect(await store.sumPlanUsage("plan-1")).toBeNull()

    // A later revision records usage; the null-usage v1 row is skipped by the sum.
    const promoted = await store.promotePlanVersion(
      promoteInput({ usage: { inputTokens: 50, outputTokens: 10, model: "openai/gpt-5.6-luna" } }),
    )
    expect(promoted.ok).toBe(true)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version WHERE usage_input_tokens IS NULL")).toBe(1)
    expect(await store.sumPlanUsage("plan-1")).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      byModel: [{ inputTokens: 50, outputTokens: 10, model: "openai/gpt-5.6-luna" }],
    })
  })

  it("createActivePlan with a missing profile throws atomically: no plan, no version, no profile row", async () => {
    const { store, db } = createD1Store()
    await expect(createPlan(store, createInput())).rejects.toThrow("meal_profile row missing for chat chat-1")
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan")).toBe(0)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(0)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_profile")).toBe(0)
  })

  it("rejects an initial plan generated against an outdated profile configuration", async () => {
    const { store, db } = createD1Store()
    const original = await store.loadOrCreateProfile(CHAT)
    await store.saveMealProfileConfiguration({
      chatId: CHAT,
      expectedVersion: original.configurationVersion,
      profile: original.profile,
      customPolicies: original.customPolicies,
      schedule: original.schedule,
      location: original.location,
    })
    await expect(
      createPlan(store, createInput({ profileConfigurationVersion: original.configurationVersion })),
    ).rejects.toThrow("meal profile changed during plan generation")
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan")).toBe(0)
  })

  it("createActivePlan with a missing profile does not replace a prior active plan (supersede guarded)", async () => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan WHERE status = 'active'")).toBe(1)

    // Simulate the programming-error precondition (profile row deleted).
    db.prepare("DELETE FROM meal_profile WHERE chat_id = ?").run(CHAT)
    await expect(createPlan(store, createInput({ planId: "plan-2" }))).rejects.toThrow(
      "meal_profile row missing for chat chat-1",
    )

    // The prior plan is still active, no successor, no orphan version.
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan WHERE status = 'active'")).toBe(1)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan WHERE status = 'replaced'")).toBe(0)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(1)
  })

  it("promotePlanVersion with a missing profile throws atomically: no version, no advance, no batch, inventory unmoved", async () => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput({ weeklyInventory: { items: [], notes: ["original"] } }))

    db.prepare("DELETE FROM meal_profile WHERE chat_id = ?").run(CHAT)
    await expect(
      store.promotePlanVersion(
        promoteInput({
          inventory: {
            weeklyInventory: { items: [{ name: "dosa", status: "available" as const }], notes: ["stale write"] },
            weeklyExceptions: { items: [] },
          },
          feedbackBatch: { batchId: "plan-1:v2", items: [{ id: "tg-9", text: "x" }] },
        }),
      ),
    ).rejects.toThrow("meal_profile row missing for chat chat-1")

    const active = await store.activePlan(CHAT)
    expect(active?.plan.currentVersion).toBe(1)
    expect(active?.plan.weeklyInventory.notes).toEqual(["original"])
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(1)
    expect(d1Count(db, "SELECT count(*) AS count FROM feedback_batch")).toBe(0)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan WHERE status = 'active'")).toBe(1)
  })

  it.each([false, true])("rejects late initial persistence with a valid lease (prior plan: %s)", async (hasPrior) => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    if (hasPrior) await createPlan(store, createInput())
    const before = await store.activePlan(CHAT)
    await store.startPlanGeneration({
      chatId: CHAT,
      generationId: "late-lease",
      expiresAt: "2999-01-01T00:00:00.000Z",
    })
    await expect(
      store.createActivePlan(
        createInput({
          planId: "late-plan",
          generationId: "late-lease",
          weekEnd: "2000-01-01T00:00:00.000Z",
        }),
      ),
    ).rejects.toThrow(PlanWeekClosedError)
    expect(await store.activePlan(CHAT)).toEqual(before)
    expect(await store.activePlanGeneration(CHAT)).toMatchObject({ generationId: "late-lease" })
    expect((await store.loadOrCreateProfile(CHAT)).interactionGeneration).toBe(hasPrior ? 1 : 0)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan")).toBe(hasPrior ? 1 : 0)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(hasPrior ? 1 : 0)
  })

  it.each([false, true])("uses D1 replacement time (old deadline crossed: %s)", async (crossed) => {
    let beforeCreate: (() => void) | undefined
    const { db, d1 } = createD1TestDb(undefined, (sql) => {
      if (sql.startsWith("INSERT INTO meal_plan (")) beforeCreate?.()
    })
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    const cutoff = crossed ? "2000-01-01T00:00:00.000Z" : WEEKS.weekEnd
    beforeCreate = () => {
      db.prepare("UPDATE meal_plan SET week_end = ? WHERE plan_id = 'plan-1'").run(cutoff)
    }
    const next = await createPlan(store, createInput({ planId: "plan-2", weekStart: "2999-09-14T00:00:00.000Z" }))
    const prior = await store.planById(CHAT, "plan-1")
    expect(prior?.plan.replacedAt).toBe(next.version.createdAt)
    expect(prior?.plan.replacedAt).toBe(next.plan.createdAt)
    expect(String(prior?.plan.replacedAt) > cutoff).toBe(crossed)
    expect(next.previousReplaced).toBe(true)
  })

  it.each([
    "revision",
    "accept",
    "reject",
    "dish",
    "dish retry",
  ] as const)("checks the D1 cutoff at execution for %s", async (operation) => {
    let beforeWrite: ((sql: string) => void) | undefined
    const { db, d1 } = createD1TestDb(undefined, (sql) => beforeWrite?.(sql))
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    const seedDefinition = SEED_PROFILE.mealDefinitions?.[0]
    if (!seedDefinition) throw new Error("Expected a seed meal definition")
    await createPlan(
      store,
      createInput({
        provisionalMealDefinitions: [{ ...seedDefinition, id: "provisional", status: "provisional" }],
      }),
    )
    const decision = { chatId: CHAT, planId: "plan-1", version: 1 }
    if (operation === "accept") {
      // Make acceptance observable even though version 1 starts approved.
      db.exec("UPDATE meal_plan SET approved_version = NULL WHERE plan_id = 'plan-1'")
    }
    const before = await store.activePlan(CHAT)
    let writeSeen = false
    beforeWrite = (sql) => {
      if (operation === "revision" && !sql.startsWith("INSERT INTO meal_plan_version")) return
      if (operation !== "revision" && !/^UPDATE meal_plan\s+SET/u.test(sql)) return
      beforeWrite = undefined
      writeSeen = true
      if (operation === "dish retry") {
        db.exec("UPDATE meal_plan SET rejected_meal_ids_json = '[\"other\"]' WHERE plan_id = 'plan-1'")
        beforeWrite = (sql) => {
          if (!sql.includes("SELECT p.rejected_meal_ids_json")) return
          beforeWrite = undefined
          db.exec("UPDATE meal_plan SET week_end = '2000-01-01T00:00:00.000Z' WHERE plan_id = 'plan-1'")
        }
        return
      }
      db.exec("UPDATE meal_plan SET week_end = '2000-01-01T00:00:00.000Z' WHERE plan_id = 'plan-1'")
    }

    if (operation === "revision") {
      expect(await store.promotePlanVersion(promoteInput())).toEqual({ ok: false, reason: "stale" })
    } else if (operation === "accept" || operation === "reject") {
      expect(await store.decidePlanVersion({ ...decision, action: operation })).toBe(false)
    } else {
      expect(await store.rejectPlanDishes({ ...decision, mealIds: ["provisional"] })).toBe(false)
    }
    expect(writeSeen).toBe(true)
    expect(await store.activePlan(CHAT)).toEqual({
      ...before,
      plan: {
        ...before?.plan,
        weekEnd: "2000-01-01T00:00:00.000Z",
        rejectedMealIds: operation === "dish retry" ? ["other"] : [],
      },
    })
    expect((await store.loadOrCreateProfile(CHAT)).interactionGeneration).toBe(1)
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(1)
  })

  it.each([
    "failed",
    "processing",
  ] as const)("applies revision effects only on a successful insert (%s batch)", async (status) => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    const { ok } = await store.acceptFeedbackBatch({
      batchId: "mini-app-batch",
      planId: "plan-1",
      chatId: CHAT,
      baseVersion: 1,
      workflowInstanceId: "instance-1",
      idempotencyKey: "request",
      items: [{ text: "Please revise", target: { kind: "plan" } }],
    })
    expect(ok).toBe(true)
    expect(await store.markFeedbackBatchDelivered("mini-app-batch")).toBe(true)
    const now = new Date().toISOString()
    expect(await store.claimFeedbackBatchForWorkflow("mini-app-batch", "instance-1", now)).toMatchObject({
      status: "processing",
    })
    if (status === "failed") expect(await store.markFeedbackBatchFailed("mini-app-batch", "workflow", now)).toBe(true)

    const before = await store.activePlan(CHAT)
    const batchBefore = db.prepare("SELECT * FROM feedback_batch").get()
    const result = await store.promotePlanVersion(
      promoteInput({
        inventory: { weeklyInventory: { items: [], notes: ["revised"] }, weeklyExceptions: { items: [] } },
        feedbackBatch: { batchId: "mini-app-batch", items: [], consumeExisting: true },
      }),
    )

    if (status === "failed") {
      expect(result).toEqual({ ok: false, reason: "stale" })
      expect(await store.activePlan(CHAT)).toEqual(before)
      expect(before?.plan.approvedVersion).toBe(1)
      expect((await store.loadOrCreateProfile(CHAT)).interactionGeneration).toBe(1)
      expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(1)
      expect(db.prepare("SELECT * FROM feedback_batch").get()).toEqual(batchBefore)
    } else {
      expect(result).toMatchObject({
        ok: true,
        version: { version: 2, feedbackBatchId: "mini-app-batch" },
        generation: 2,
      })
      expect(await store.activePlan(CHAT)).toMatchObject({
        plan: { currentVersion: 2, approvedVersion: null, weeklyInventory: { notes: ["revised"] } },
        version: { version: 2 },
      })
      expect(db.prepare("SELECT status FROM feedback_batch").get()).toEqual({ status: "consumed" })
    }
  })

  it("a stale promote returns stale with no state changes", async () => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, createInput())
    const first = await store.promotePlanVersion(promoteInput())
    expect(first.ok).toBe(true)

    const stale = await store.promotePlanVersion(
      promoteInput({ baseVersion: 1, feedbackBatch: { batchId: "plan-1:v2", items: [{ id: "tg-5", text: "late" }] } }),
    )
    expect(stale).toEqual({ ok: false, reason: "stale" })

    expect(await store.activePlan(CHAT)).toMatchObject({
      plan: { currentVersion: 2 },
      version: { version: 2 },
    })
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(2)
    expect(d1Count(db, "SELECT count(*) AS count FROM feedback_batch")).toBe(0)
    expect((await store.loadOrCreateProfile(CHAT)).interactionGeneration).toBe(2)
  })

  it("a cross-chat promotion (plan A id + chat B) is stale and changes neither plan nor either generation", async () => {
    const { store, db } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    await store.loadOrCreateProfile("chat-2")
    await createPlan(store, createInput())
    expect(d1Scalar(db, "SELECT interaction_generation FROM meal_profile WHERE chat_id = ?", "chat-2")).toBe(0)

    const cross = await store.promotePlanVersion(promoteInput({ chatId: "chat-2" }))
    expect(cross).toEqual({ ok: false, reason: "stale" })

    expect(await store.activePlan(CHAT)).toMatchObject({ plan: { currentVersion: 1 }, version: { version: 1 } })
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_version")).toBe(1)
    expect(d1Count(db, "SELECT count(*) AS count FROM feedback_batch")).toBe(0)
    expect(d1Scalar(db, "SELECT interaction_generation FROM meal_profile WHERE chat_id = ?", CHAT)).toBe(1)
    expect(d1Scalar(db, "SELECT interaction_generation FROM meal_profile WHERE chat_id = ?", "chat-2")).toBe(0)
  })

  it("serialize-and-supersede at the D1 level: a second create replaces the first, generation 1 then 2", async () => {
    const { store } = createD1Store()
    await store.loadOrCreateProfile(CHAT)
    const first = await createPlan(store, createInput())
    expect(first.generation).toBe(1)
    const second = await createPlan(store, createInput({ planId: "plan-2" }))
    expect(second.previousReplaced).toBe(true)
    expect(second.generation).toBe(2)
    expect(await store.activePlan(CHAT)).toMatchObject({ plan: { planId: "plan-2", currentVersion: 1 } })
  })

  it("migration CHECK constraints reject non-canonical enum values", () => {
    const { db } = createD1Store()
    const now = "2026-09-07T00:00:00.000Z"
    const valid = {
      plan_id: "plan-1",
      chat_id: CHAT,
      week_start: now,
      week_end: now,
      timezone: "Asia/Kolkata",
      instance_id: "wf-1",
      created_at: now,
      updated_at: now,
    }
    const bad = { ...valid, plan_id: "bad-status", status: "paused" }
    expect(() =>
      db
        .prepare(
          `INSERT INTO meal_plan (${Object.keys(bad).join(", ")}) VALUES (${Object.keys(bad)
            .map(() => "?")
            .join(", ")})`,
        )
        .run(...Object.values(bad)),
    ).toThrow("constraint failed")
    expect(() =>
      db
        .prepare(
          "INSERT INTO meal_plan_version (plan_id, version, candidate_json, evaluation_json, request_kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("plan-1", 99, "{}", "{}", "supersede", now),
    ).toThrow("constraint failed")
  })

  it("migration stays D1-compatible: no GLOB/LIKE patterns (node:sqlite accepts them, D1 rejects them) and the enum CHECKs are present", () => {
    const migration = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../migrations/0001_init.sql"),
      "utf8",
    ).replace(/^\s*--.*$/gm, "")
    expect(migration).not.toMatch(/GLOB|LIKE/i)
    expect(migration).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'active'\s*,\s*'replaced'\s*\)\s*\)/i)
    expect(migration).toMatch(/CHECK\s*\(\s*request_kind\s+IN\s*\(\s*'initial_plan'\s*,\s*'revision'\s*\)\s*\)/i)
  })
})

describe.each([
  ["in-memory", async () => newStore()],
  [
    "D1",
    async () => {
      const { store } = createD1Store()
      await store.loadOrCreateProfile(CHAT)
      return store
    },
  ],
] as const)("Mini App durable contracts (%s)", (_name, makeStore) => {
  it("round-trips immutable policy snapshots and rule results across plan versions", async () => {
    const store = await makeStore()
    const snapshot = [
      {
        id: "custom",
        label: "Original label",
        scope: "persistent" as const,
        value: "Original",
        rules: [
          {
            id: "default",
            type: "free-form" as const,
            instruction: "Original",
            onFailure: "block" as const,
            onUncertainty: "warn" as const,
            onTradeOff: "warn" as const,
          },
        ],
      },
    ]
    const result = {
      ...evaluation(),
      policySnapshot: snapshot,
      policyRuleResults: [
        {
          policyId: "custom",
          ruleId: "default",
          evaluator: "free-form",
          verdict: "supported" as const,
          disposition: "none" as const,
        },
      ],
    }
    await createPlan(store, createInput({ evaluation: result }))
    snapshot[0].label = "Changed after save"
    expect((await store.activePlan(CHAT))?.version.evaluation.policySnapshot?.[0].label).toBe("Original label")
    const revisedSnapshot = [{ ...snapshot[0], label: "Revision label" }]
    const promoted = await store.promotePlanVersion(
      promoteInput({ evaluation: { ...result, policySnapshot: revisedSnapshot } }),
    )
    expect(promoted.ok).toBe(true)
    expect((await store.activePlan(CHAT))?.version.evaluation).toMatchObject({
      policySnapshot: revisedSnapshot,
      policyRuleResults: result.policyRuleResults,
    })
  })

  it("saves full profile configuration with an optimistic version CAS", async () => {
    const store = await makeStore()
    const original = await store.loadOrCreateProfile(CHAT)
    const edited = {
      ...original.profile,
      dietaryExclusions: [...original.profile.dietaryExclusions, "sesame"],
    }
    const saved = await store.saveMealProfileConfiguration({
      chatId: CHAT,
      expectedVersion: original.configurationVersion,
      profile: edited,
      customPolicies: original.customPolicies,
      schedule: original.schedule,
      location: { country: "India", city: "Bengaluru" },
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    expect(saved.profile.configurationVersion).toBe(original.configurationVersion + 1)
    expect(saved.profile.profile.mealDefinitions).toEqual(original.profile.mealDefinitions)
    expect(saved.profile.profile.dishRepertoire).toEqual(original.profile.dishRepertoire)
    expect(saved.profile.location).toEqual({ country: "India", city: "Bengaluru" })

    const stale = await store.saveMealProfileConfiguration({
      chatId: CHAT,
      expectedVersion: original.configurationVersion,
      profile: original.profile,
      customPolicies: original.customPolicies,
      schedule: original.schedule,
      location: null,
    })
    expect(stale).toEqual({ ok: false, reason: "conflict" })
    expect((await store.loadOrCreateProfile(CHAT)).profile.dietaryExclusions).toEqual(edited.dietaryExclusions)
  })

  it("round-trips composed and current-week rules through configuration saves", async () => {
    const store = await makeStore()
    const original = await store.loadOrCreateProfile(CHAT)
    const policies = [
      ...original.customPolicies,
      {
        id: "week-rule",
        label: "This week",
        scope: "current_week" as const,
        value: "Keep it simple",
        rules: [
          {
            id: "default",
            type: "free-form" as const,
            instruction: "Keep it simple",
            onFailure: "warn" as const,
            onUncertainty: "block" as const,
            onTradeOff: "warn" as const,
          },
        ],
      },
    ]
    const saved = await store.saveMealProfileConfiguration({
      chatId: CHAT,
      expectedVersion: original.configurationVersion,
      profile: original.profile,
      customPolicies: policies,
      schedule: original.schedule,
      location: original.location,
    })
    expect(saved.ok).toBe(true)
    expect((await store.loadOrCreateProfile(CHAT)).customPolicies).toEqual(policies)
  })

  it("allows only one concurrent save using the same profile version", async () => {
    const store = await makeStore()
    const original = await store.loadOrCreateProfile(CHAT)
    const save = (exclusion: string) =>
      store.saveMealProfileConfiguration({
        chatId: CHAT,
        expectedVersion: original.configurationVersion,
        profile: { ...original.profile, dietaryExclusions: [...original.profile.dietaryExclusions, exclusion] },
        customPolicies: original.customPolicies,
        schedule: original.schedule,
        location: null,
      })
    const results = await Promise.all([save("sesame"), save("mustard")])
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, reason: "conflict" }])
    const latest = await store.loadOrCreateProfile(CHAT)
    expect(latest.configurationVersion).toBe(original.configurationVersion + 1)
    const winningExclusion = latest.profile.dietaryExclusions.find((item) => item === "sesame" || item === "mustard")
    expect(winningExclusion).toBeDefined()
    const success = results.find((result) => result.ok)
    expect(success?.ok && success.profile.profile.dietaryExclusions).toContain(winningExclusion)
  })

  it("keeps old review-session inserts working after the settings migration", () => {
    const { db } = createD1TestDb()
    expect(() =>
      db
        .prepare(
          `INSERT INTO mini_app_session (session_id, token_hash, telegram_user_id, chat_id, plan_id, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("old-worker-session", "old-worker-token", "parent-1", CHAT, "plan-1", "2999-01-01", "2026-09-01"),
    ).not.toThrow()
    expect(db.prepare("SELECT scope FROM mini_app_session WHERE session_id = ?").get("old-worker-session")).toEqual({
      scope: "review",
    })
  })

  it("consumes each settings launch reference once and binds it to one user", async () => {
    const store = await makeStore()
    await store.createMiniAppSettingsLaunch({
      tokenHash: "settings-reference-digest",
      telegramUserId: "parent-1",
      chatId: CHAT,
      expiresAt: "2026-09-07T00:10:00.000Z",
      createdAt: "2026-09-07T00:00:00.000Z",
    })
    expect(
      await store.consumeMiniAppSettingsLaunch("settings-reference-digest", "other-user", "2026-09-07T00:05:00.000Z"),
    ).toBeNull()
    expect(
      await store.consumeMiniAppSettingsLaunch("settings-reference-digest", "parent-1", "2026-09-07T00:05:00.000Z"),
    ).toMatchObject({ chatId: CHAT, telegramUserId: "parent-1" })
    expect(
      await store.consumeMiniAppSettingsLaunch("settings-reference-digest", "parent-1", "2026-09-07T00:05:00.000Z"),
    ).toBeNull()
  })

  it("fences plan creation to the current unexpired generation lease", async () => {
    const store = await makeStore()
    await createPlan(store, createInput())
    await store.startPlanGeneration({
      chatId: CHAT,
      generationId: "generation-2",
      expiresAt: "2999-01-01T00:00:00.000Z",
    })

    await expect(
      store.createActivePlan(createInput({ planId: "stale-plan", generationId: "generation-1" })),
    ).rejects.toThrow("generation lease missing or expired")
    expect(await store.activePlan(CHAT)).toMatchObject({ plan: { planId: "plan-1", status: "active" } })

    await store.startPlanGeneration({
      chatId: CHAT,
      generationId: "generation-expired",
      expiresAt: "2020-01-01T00:00:00.000Z",
    })
    await expect(
      store.createActivePlan(createInput({ planId: "expired-plan", generationId: "generation-expired" })),
    ).rejects.toThrow("generation lease missing or expired")
    expect(await store.activePlanGeneration(CHAT, "3000-01-01T00:00:00.000Z")).toBeNull()

    await store.startPlanGeneration({
      chatId: CHAT,
      generationId: "generation-3",
      expiresAt: "2999-01-01T00:00:00.000Z",
    })
    await createPlan(store, createInput({ planId: "plan-3", generationId: "generation-3" }))
    expect(await store.activePlanGeneration(CHAT)).toBeNull()
  })

  it("keeps private chat scope, expires opaque sessions, and rejects replayed init data", async () => {
    const store = await makeStore()
    await createPlan(store, createInput())
    const context = await store.upsertMiniAppReviewContext({
      telegramUserId: "parent-1",
      chatId: CHAT,
      planId: "plan-1",
      weekEnd: WEEKS.weekEnd,
    })
    expect((await store.resolveMiniAppReviewContext("parent-1"))?.chatId).toBe(CHAT)
    expect(context.planId).toBe("plan-1")

    await store.createMiniAppSession({
      sessionId: "session-1",
      tokenHash: "digest",
      telegramUserId: "parent-1",
      chatId: CHAT,
      planId: "plan-1",
      expiresAt: "2026-09-07T00:10:00.000Z",
      createdAt: "2026-09-07T00:00:00.000Z",
    })
    expect(await store.readMiniAppSession("digest", "2026-09-07T00:05:00.000Z")).toMatchObject({ chatId: CHAT })
    expect(await store.readMiniAppSession("digest", "2026-09-07T00:10:00.000Z")).toBeNull()
    expect(
      await store.consumeMiniAppInitDataFingerprint(
        "launch-digest",
        "2026-09-07T00:10:00.000Z",
        "2026-09-07T00:00:00.000Z",
      ),
    ).toBe(true)
    expect(
      await store.consumeMiniAppInitDataFingerprint(
        "launch-digest",
        "2026-09-07T00:10:00.000Z",
        "2026-09-07T00:01:00.000Z",
      ),
    ).toBe(false)
  })

  it("falls back to the replaced plan context until the new active plan gets its review button", async () => {
    const store = await makeStore()
    await createPlan(store, createInput())
    await store.upsertMiniAppReviewContext({
      telegramUserId: "parent-1",
      chatId: CHAT,
      planId: "plan-1",
      weekEnd: WEEKS.weekEnd,
    })

    await createPlan(
      store,
      createInput({
        planId: "plan-2",
        instanceId: "instance-2",
        generationId: "generation-2",
        weekStart: "2999-09-14T00:00:00.000Z",
        weekEnd: "2999-09-19T23:59:59.000Z",
      }),
    )

    expect(await store.resolveMiniAppReviewContext("parent-1")).toMatchObject({ planId: "plan-1" })

    await store.upsertMiniAppReviewContext({
      telegramUserId: "parent-1",
      chatId: CHAT,
      planId: "plan-2",
      weekEnd: "2999-09-19T23:59:59.000Z",
    })
    expect(await store.resolveMiniAppReviewContext("parent-1")).toMatchObject({ planId: "plan-2" })
  })

  it("keeps generation leases token-scoped and blocks feedback while generation is active", async () => {
    const store = await makeStore()
    await createPlan(store, createInput())
    await store.startPlanGeneration({
      chatId: CHAT,
      generationId: "generation-1",
      startedAt: "2026-09-07T00:00:00.000Z",
      expiresAt: "2999-09-07T01:00:00.000Z",
    })
    expect(await store.activePlanGeneration(CHAT, "2026-09-07T00:30:00.000Z")).toMatchObject({
      generationId: "generation-1",
      status: "generating",
    })
    expect(await store.finishPlanGeneration(CHAT, "wrong-generation")).toBe(false)
    expect(await store.activePlanGeneration(CHAT, "2026-09-07T00:30:00.000Z")).not.toBeNull()

    expect(
      await store.acceptFeedbackBatch({
        batchId: "blocked-batch",
        planId: "plan-1",
        chatId: CHAT,
        baseVersion: 1,
        workflowInstanceId: "instance-1",
        idempotencyKey: "blocked-request",
        items: [{ text: "wait", target: { kind: "plan" } }],
      }),
    ).toEqual({ ok: false, reason: "generating" })

    expect(await store.finishPlanGeneration(CHAT, "generation-1")).toBe(true)
    expect(await store.activePlanGeneration(CHAT, "2026-09-07T00:30:00.000Z")).toBeNull()
    expect(
      await store.acceptFeedbackBatch({
        batchId: "accepted-after-generation",
        planId: "plan-1",
        chatId: CHAT,
        baseVersion: 1,
        workflowInstanceId: "instance-1",
        idempotencyKey: "accepted-request",
        items: [{ text: "now", target: { kind: "plan" } }],
      }),
    ).toMatchObject({ ok: true, batch: { status: "accepted" } })
  })

  it("hydrates the latest plan for each week through chat-scoped history reads", async () => {
    const store = await makeStore()
    for (let index = 1; index <= MAX_MEAL_PLAN_HISTORY + 2; index++) {
      const planId = `plan-${String(index).padStart(2, "0")}`
      const weekStart = new Date(Date.UTC(2999, 0, index)).toISOString()
      await createPlan(
        store,
        createInput({
          planId,
          instanceId: `instance-${planId}`,
          weekStart,
          weekEnd: new Date(Date.UTC(2999, 0, index + 5, 23, 59, 59)).toISOString(),
        }),
      )
    }

    const history = await store.listPlanHistory(CHAT)
    expect(history).toHaveLength(MAX_MEAL_PLAN_HISTORY)
    expect(history[0]).toMatchObject({ plan: { planId: "plan-14", status: "active" }, version: { version: 1 } })
    expect(history.at(-1)).toMatchObject({ plan: { planId: "plan-03", status: "replaced" }, version: { version: 1 } })
    expect(await store.planById(CHAT, "plan-03")).toMatchObject({ plan: { status: "replaced" } })
    expect(await store.planById("other-chat", "plan-03")).toBeNull()
  })

  it("shows one newest plan per week and retains other weeks after regeneration", async () => {
    const store = await makeStore()
    await createPlan(store, createInput({ planId: "old-october", weekStart: "2026-10-05T00:00:00.000Z" }))
    await createPlan(store, createInput({ planId: "september", weekStart: "2026-09-28T00:00:00.000Z" }))
    await createPlan(
      store,
      createInput({ planId: "new-october", weekStart: "2026-10-05T00:00:00.000Z", instanceId: "new-october" }),
    )

    const history = await store.listPlanHistory(CHAT)
    expect(history.map(({ plan }) => [plan.planId, plan.weekStart, plan.status])).toEqual([
      ["new-october", "2026-10-05T00:00:00.000Z", "active"],
      ["september", "2026-09-28T00:00:00.000Z", "replaced"],
    ])
    // Replacement keeps immutable records available for exact-week reads and stale links.
    expect(await store.latestPlanForWeek(CHAT, "2026-10-05T00:00:00.000Z")).toMatchObject({
      plan: { planId: "new-october", status: "active" },
    })
    expect(await store.planById(CHAT, "old-october")).toMatchObject({ plan: { status: "replaced" } })
  })

  it("accepts one version-bound batch idempotently and advances its dispatch lifecycle", async () => {
    const store = await makeStore()
    await createPlan(store, createInput())
    const input = {
      batchId: "batch-1",
      planId: "plan-1",
      chatId: CHAT,
      baseVersion: 1,
      workflowInstanceId: "instance-1",
      idempotencyKey: "request-1",
      items: [{ id: "item-1", text: "Too many new dishes", target: { kind: "plan" as const } }],
    }
    const accepted = await store.acceptFeedbackBatch(input)
    expect(accepted).toMatchObject({
      ok: true,
      duplicate: false,
      batch: {
        status: "accepted",
        items: [{ id: "mini-1" }],
        chatId: CHAT,
        workflowInstanceId: "instance-1",
        weekEnd: WEEKS.weekEnd,
      },
    })
    expect(await store.acceptFeedbackBatch({ ...input, batchId: "batch-other" })).toMatchObject({
      ok: true,
      duplicate: true,
    })
    expect(await store.markFeedbackBatchDelivered("batch-1")).toBe(true)
    expect(
      await store.claimFeedbackBatchForWorkflow("batch-1", "wrong-instance", "2026-09-07T00:01:30.000Z"),
    ).toBeNull()
    expect(
      await store.claimFeedbackBatchForWorkflow("batch-1", "instance-1", "2026-09-07T00:01:00.000Z"),
    ).toMatchObject({ status: "processing" })
    expect(await store.claimFeedbackBatchForWorkflow("batch-1", "instance-1", "2026-09-07T00:01:15.000Z")).toBeNull()
    expect(await store.markFeedbackBatchFailed("batch-1", "workflow", "2026-09-07T00:02:00.000Z")).toBe(true)
    expect(await store.claimFeedbackBatchFailureNotification("batch-1", "2026-09-07T00:03:00.000Z")).toBe(true)
    expect(await store.claimFeedbackBatchFailureNotification("batch-1", "2026-09-07T00:04:00.000Z")).toBe(false)
  })

  it("normalizes valid cell targets and rejects malformed or nonexistent feedback", async () => {
    const store = await makeStore()
    await createPlan(
      store,
      createInput({
        candidate: candidate({
          Mon: {
            breakfast: { dish: "poha", vegetarian: true, items: ["poha"], cookMinutes: 10, priorNightPrep: false },
          },
        }),
      }),
    )
    const base = { planId: "plan-1", chatId: CHAT, baseVersion: 1, workflowInstanceId: "instance-1" }
    const cell = await store.acceptFeedbackBatch({
      ...base,
      batchId: "cell-batch",
      idempotencyKey: "cell-request",
      items: [{ text: "  Please change this  ", target: { kind: "cell", day: "Mon", slot: "breakfast" } }],
    })
    expect(cell).toMatchObject({
      ok: true,
      batch: {
        items: [{ id: "mini-1", text: "Please change this", target: { kind: "cell", day: "Mon", slot: "breakfast" } }],
      },
    })
    await expect(
      store.acceptFeedbackBatch({ ...base, batchId: "bad-1", idempotencyKey: "bad-1", items: [] }),
    ).resolves.toEqual({ ok: false, reason: "invalid_items" })
    await expect(
      store.acceptFeedbackBatch({
        ...base,
        batchId: "bad-2",
        idempotencyKey: "bad-2",
        items: [{ text: "missing cell", target: { kind: "cell", day: "Mon", slot: "school-lunch" } }],
      }),
    ).resolves.toEqual({ ok: false, reason: "invalid_items" })
  })
})

describe("completed week repertoire", () => {
  const open = "2030-09-07T23:59:00.000Z"
  const cutoff = "2030-09-07T23:59:59.999Z"
  const late = "2030-09-08T00:15:00.000Z"
  const dish: MealDefinition = {
    id: "new-roasted-squash",
    name: "Roasted squash",
    vegetarian: true,
    principalIngredients: ["squash"],
    requiredIngredients: ["squash", "yogurt"],
    optionalIngredients: ["parsley"],
    packedFood: { suitable: false, dry: false },
    suitableSlots: ["home-lunch"],
    typicalCookMinutes: 25,
    priorNightPrep: "required",
    status: "provisional",
  }
  const input = (overrides: Partial<CreateActivePlanInput> = {}) =>
    createInput({
      weekStart: "2030-09-02T00:00:00.000Z",
      weekEnd: cutoff,
      provisionalMealDefinitions: [dish],
      candidate: candidate({
        Mon: { "home-lunch": { dish: dish.name, items: [], vegetarian: true, cookMinutes: 25, priorNightPrep: true } },
      }),
      ...overrides,
    })

  it.each(["D1", "memory"])("%s promotes the saved definition once at cutoff", async (kind) => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(open)
      const store =
        kind === "D1" ? createMealPlanningStore(createClockedD1TestDb().d1) : createInMemoryMealPlanningStore()
      const initialProfile = await store.loadOrCreateProfile(CHAT)
      const initialConfigurationVersion = initialProfile.configurationVersion
      await createPlan(store, input())
      expect(await store.claimDueMealCompletion(new Set())).toBeNull()
      vi.setSystemTime(cutoff)
      const target = await store.claimDueMealCompletion(new Set())
      expect(target).toEqual({ planId: "plan-1", chatId: CHAT, weekEnd: cutoff })
      if (!target) throw new Error("Expected a due plan")
      expect(await store.completeEligibleMealPlan(target)).toEqual({ added: 1, skipped: 0, invalid: 0 })
      expect(await store.completeEligibleMealPlan(target)).toBeNull()
      const loaded = await store.loadOrCreateProfile(CHAT)
      expect(loaded.configurationVersion).toBe(initialConfigurationVersion + 1)
      expect(loaded.profile.mealDefinitions).toContainEqual({ ...dish, status: "established" })
      expect((await store.activePlan(CHAT))?.version.provisionalMealDefinitions).toEqual([dish])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["D1", "memory"])("%s replays a saved closure and preserves newer context", async (kind) => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(open)
      const store =
        kind === "D1" ? createMealPlanningStore(createClockedD1TestDb().d1) : createInMemoryMealPlanningStore()
      await store.loadOrCreateProfile(CHAT)
      await createPlan(store, input())
      const baseline = await store.activePlan(CHAT)
      if (!baseline) throw new Error("Expected an active plan")
      const scope = { planId: "plan-1", chatId: CHAT, baseVersion: 1 }
      const weeklyInventory = { items: [], notes: [] }
      const weeklyExceptions = {
        items: [{ kind: "school_closed" as const, instruction: "Closed Monday", appliesTo: { day: "Mon" } }],
      }
      const update = { ...scope, weeklyInventory, weeklyExceptions, expectedWeekContext: baseline.plan }
      expect(await store.updateWeeklyContext(update)).toEqual({ ok: true })
      const saved = await store.activePlan(CHAT)
      if (!saved) throw new Error("Expected the saved context")
      vi.setSystemTime(Date.parse(open) + 1000)
      expect(await store.updateWeeklyContext(update)).toEqual({ ok: true })
      expect(await store.activePlan(CHAT)).toEqual(saved)

      const newerInventory = { ...weeklyInventory, notes: ["New inventory note"] }
      expect(
        await store.updateWeeklyContext({
          ...update,
          weeklyInventory: newerInventory,
          expectedWeekContext: saved.plan,
        }),
      ).toEqual({ ok: true })
      const staleContext = { weeklyInventory, weeklyExceptions: { items: [] } }
      const stale = { ok: false, reason: "stale" }
      expect(await store.updateWeeklyContext(update)).toEqual(stale)
      expect(
        await store.promotePlanVersion(promoteInput({ expectedWeekContext: baseline.plan, inventory: staleContext })),
      ).toEqual(stale)
      expect(
        await store.updateWeeklyContext({ ...scope, ...staleContext, expectedWeekContext: baseline.plan }),
      ).toEqual(stale)
      expect((await store.activePlan(CHAT))?.plan).toMatchObject({
        currentVersion: 1,
        weeklyExceptions,
        weeklyInventory: newerInventory,
      })
      vi.setSystemTime(late)
      expect(await store.updateWeeklyContext({ ...update, weeklyInventory: newerInventory })).toEqual(stale)
      expect(await store.completeEligibleMealPlan({ ...scope, weekEnd: cutoff })).toEqual({
        added: 0,
        skipped: 0,
        invalid: 0,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps in-memory completion evidence independent of submitted objects and read results", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(open)
      const store = await newStore()
      const weeklyExceptions = {
        items: [{ kind: "school_closed" as const, instruction: "Closed Monday", appliesTo: { day: "Mon" } }],
      }
      await createPlan(store, input({ weeklyExceptions }))
      const read = await store.activePlan(CHAT)
      if (!read) throw new Error("Expected an active plan")
      vi.setSystemTime(late)
      weeklyExceptions.items.length = 0
      read.plan.weeklyExceptions.items.length = 0
      expect(await store.completeEligibleMealPlan({ planId: "plan-1", chatId: CHAT, weekEnd: cutoff })).toEqual({
        added: 0,
        skipped: 0,
        invalid: 0,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["null", "{}"])("records invalid completion when the definition snapshot is %s", async (snapshot) => {
    let now = open
    const { db, d1 } = createClockedD1TestDb(() => now)
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, input())
    db.prepare("UPDATE meal_plan_version SET provisional_meals_json = ?").run(snapshot)
    now = late
    const target = { planId: "plan-1", chatId: CHAT, weekEnd: cutoff }
    expect(await store.completeEligibleMealPlan(target)).toEqual({ added: 0, skipped: 0, invalid: 1 })
    expect(d1Scalar(db, "SELECT invalid_count FROM meal_plan_completion")).toBe(1)
    expect(await store.completeEligibleMealPlan(target)).toBeNull()
  })

  it("surfaces unreadable rejection history without replacing the stored evidence", async () => {
    const { db, d1 } = createClockedD1TestDb(() => open)
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, input())
    const unreadable = '["already-rejected",'
    db.prepare("UPDATE meal_plan SET rejected_meal_ids_json = ?").run(unreadable)
    await expect(
      store.rejectPlanDishes({ planId: "plan-1", chatId: CHAT, version: 1, mealIds: [dish.id] }),
    ).rejects.toThrow()
    expect(d1Scalar(db, "SELECT rejected_meal_ids_json FROM meal_plan")).toBe(unreadable)
  })

  it("uses the frozen exceptions on an unchanged plan and keeps a dish with another surviving cell", async () => {
    let now = open
    const store = createMealPlanningStore(createClockedD1TestDb(() => now).d1)
    await store.loadOrCreateProfile(CHAT)
    const closedDish = { ...dish, id: "closed", name: "Canceled squash" }
    const lunchDish = { ...dish, id: "half", name: "Omitted lunch" }
    const retained = { ...dish, id: "retained", name: "Full-day lunch" }
    const cell = { dish: dish.name, items: [], vegetarian: true, cookMinutes: 25, priorNightPrep: true }
    await createPlan(
      store,
      input({
        provisionalMealDefinitions: [dish, closedDish, lunchDish, retained],
        candidate: candidate({
          Mon: { breakfast: { ...cell, dish: closedDish.name }, "home-lunch": cell },
          Tue: { "home-lunch": cell, "school-lunch": { ...cell, dish: lunchDish.name } },
          Wed: { "school-lunch": { ...cell, dish: retained.name } },
        }),
      }),
    )
    await store.updateWeeklyContext({
      planId: "plan-1",
      chatId: CHAT,
      baseVersion: 1,
      weeklyInventory: { items: [], notes: [] },
      weeklyExceptions: {
        items: [
          { kind: "school_closed", instruction: "Closed Monday", appliesTo: { day: " Mon " } },
          { kind: "half_day", instruction: "Half Tuesday", appliesTo: { day: "Tue" } },
          { kind: "half_day", instruction: "Half Wednesday", appliesTo: { day: "Wed" } },
          { kind: "full_day", instruction: "Full Wednesday", appliesTo: { day: "Wed" } },
        ],
      },
    })
    now = late
    await handleMealCompletionCron({}, store)
    const established = (await store.loadOrCreateProfile(CHAT)).profile.mealDefinitions?.map((entry) => entry.id)
    expect(established).toEqual(expect.arrayContaining([dish.id, retained.id]))
    expect(established).not.toContain(closedDish.id)
    expect(established).not.toContain(lunchDish.id)
  })

  it.each([
    ["D1", "initial"],
    ["D1", "revision"],
    ["D1", "legacy"],
    ["memory", "initial"],
    ["memory", "revision"],
    ["memory", "legacy"],
  ])("%s applies the saved recurring half-days (%s)", async (backend, kind) => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(open)
      const fixture = backend === "D1" ? createClockedD1TestDb() : null
      const store = fixture ? createMealPlanningStore(fixture.d1) : createInMemoryMealPlanningStore()
      const profile = await store.loadOrCreateProfile(CHAT)
      const droppedSnack = { ...dish, id: "drop-snack", name: "Canceled snack" }
      const keptLunch = { ...dish, id: "keep-lunch", name: "Full-day squash" }
      const cell = { dish: dish.name, items: [], vegetarian: true, cookMinutes: 25, priorNightPrep: true }
      const original = input({
        recurringHalfDaysSnapshot: kind === "initial" ? ["Fri", "Sat"] : undefined,
        provisionalMealDefinitions: [dish, droppedSnack, keptLunch],
        candidate: candidate({
          Fri: { "school-lunch": { ...cell, dish: keptLunch.name } },
          Sat: { snack2: { ...cell, dish: droppedSnack.name }, "school-lunch": cell },
        }),
        weeklyExceptions: { items: [{ kind: "full_day", instruction: "Full Friday", appliesTo: { day: "Fri" } }] },
      })
      await createPlan(store, original)
      if (kind === "revision") {
        expect(
          await store.promotePlanVersion(
            promoteInput({
              recurringHalfDaysSnapshot: ["Fri", "Sat"],
              allowNewFoodsSnapshot: true,
              candidate: original.candidate,
              provisionalMealDefinitions: original.provisionalMealDefinitions,
            }),
          ),
        ).toMatchObject({ ok: true })
        expect(await store.decidePlanVersion({ planId: "plan-1", chatId: CHAT, version: 2, action: "accept" })).toBe(
          true,
        )
      }
      const persisted = await store.activePlan(CHAT)
      expect(persisted?.version.recurringHalfDaysSnapshot).toEqual(kind === "legacy" ? null : ["Fri", "Sat"])
      // A profile edit after the version was saved has no bearing on completion.
      const laterSchedule = { ...SEED_SCHEDULE, halfDays: kind === "legacy" ? ["Sat"] : [] }
      if (fixture) {
        fixture.db
          .prepare("UPDATE meal_profile SET schedule_json = ? WHERE chat_id = ?")
          .run(JSON.stringify(laterSchedule), CHAT)
      } else {
        profile.schedule = laterSchedule
      }
      vi.setSystemTime(late)
      expect(await store.completeEligibleMealPlan({ planId: "plan-1", chatId: CHAT, weekEnd: cutoff })).toEqual({
        added: kind === "legacy" ? 3 : 1,
        skipped: 0,
        invalid: 0,
      })
      const ids = (await store.loadOrCreateProfile(CHAT)).profile.mealDefinitions?.map((entry) => entry.id)
      expect(ids).toContain(keptLunch.id)
      expect(ids?.includes(dish.id)).toBe(kind === "legacy")
      expect(ids?.includes(droppedSnack.id)).toBe(kind === "legacy")
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ["school_closed", { day: 1 }],
    ["school_closed", { day: "Monday-ish" }],
    ["school_closed", undefined],
    ["half_day", { day: " " }],
    ["half_day", {}],
  ])("defers completion with invalid %s evidence (%j) until repaired", async (kind, appliesTo) => {
    let now = open
    const { db, d1 } = createClockedD1TestDb(() => now)
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    const cell = { dish: dish.name, items: [], vegetarian: true, cookMinutes: 25, priorNightPrep: true }
    await createPlan(store, input({ candidate: candidate({ Mon: { "school-lunch": cell } }) }))
    const profileBefore = d1Scalar(db, "SELECT profile_json FROM meal_profile")
    const update = db.prepare("UPDATE meal_plan SET weekly_exceptions_json = ? WHERE plan_id = 'plan-1'")
    const exception = { kind, appliesTo, instruction: "Changed Monday's school schedule" }
    update.run(JSON.stringify({ items: [exception] }))
    now = late
    const target = { planId: "plan-1", chatId: CHAT, weekEnd: cutoff }
    await expect(store.completeEligibleMealPlan(target)).rejects.toThrow()
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_completion")).toBe(0)
    expect(d1Scalar(db, "SELECT profile_json FROM meal_profile")).toBe(profileBefore)

    update.run(JSON.stringify({ items: [{ ...exception, appliesTo: { day: "Mon" } }] }))
    expect(await store.completeEligibleMealPlan(target)).toEqual({ added: 0, skipped: 0, invalid: 0 })
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_completion")).toBe(1)
    expect(d1Scalar(db, "SELECT profile_json FROM meal_profile")).toBe(profileBefore)
  })

  it("retries a profile conflict without dropping the other writer's update", async () => {
    let injectConflict = false
    const { db, d1 } = createD1TestDb(undefined, (sql) => {
      if (injectConflict && sql.includes("INSERT INTO meal_plan_completion (")) {
        injectConflict = false
        db.prepare(
          "UPDATE meal_profile SET profile_json = json_set(profile_json, '$.allowNewFoods', json('false')) WHERE chat_id = ?",
        ).run(CHAT)
      }
    })
    let now = open
    db.function("strftime", (_format, _value) => now)
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, input())
    now = late
    injectConflict = true
    await expect(
      store.completeEligibleMealPlan({ planId: "plan-1", chatId: CHAT, weekEnd: cutoff }),
    ).resolves.toMatchObject({ added: 1 })
    const { profile } = await store.loadOrCreateProfile(CHAT)
    expect(profile.allowNewFoods).toBe(false)
    expect(profile.mealDefinitions).toContainEqual({ ...dish, status: "established" })
  })

  it.each([false, true])("requires explicit acceptance for a revision (accepted: %s)", async (accepted) => {
    let now = open
    const store = createMealPlanningStore(createClockedD1TestDb(() => now).d1)
    await store.loadOrCreateProfile(CHAT)
    const original = input()
    await createPlan(store, original)
    const promotion = await store.promotePlanVersion(
      promoteInput({
        candidate: original.candidate,
        allowNewFoodsSnapshot: true,
        provisionalMealDefinitions: [dish],
      }),
    )
    expect(promotion.ok).toBe(true)
    if (accepted) {
      expect(
        await store.decidePlanVersion({ planId: original.planId, chatId: CHAT, version: 2, action: "accept" }),
      ).toBe(true)
    }
    now = late
    await handleMealCompletionCron({}, store)
    const definition = (await store.loadOrCreateProfile(CHAT)).profile.mealDefinitions?.find(
      (entry) => entry.id === dish.id,
    )
    expect(definition?.status === "established").toBe(accepted)
  })

  it.each([false, true])("preserves a prior week only when replaced after cutoff (%s)", async (afterCutoff) => {
    let now = open
    const store = createMealPlanningStore(createClockedD1TestDb(() => now).d1)
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, input())
    now = afterCutoff ? late : open
    await createPlan(
      store,
      input({
        planId: "next-plan",
        weekStart: "2030-09-09T00:00:00.000Z",
        weekEnd: "2030-09-14T23:59:59.999Z",
      }),
    )
    now = late
    await handleMealCompletionCron({}, store)
    const definition = (await store.loadOrCreateProfile(CHAT)).profile.mealDefinitions?.find(
      (entry) => entry.id === dish.id,
    )
    expect(definition?.status === "established").toBe(afterCutoff)
  })

  it("records zero additions for a rejected dish without rewriting the profile", async () => {
    let now = open
    const { db, d1 } = createClockedD1TestDb(() => now)
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, input())
    expect(await store.rejectPlanDishes({ planId: "plan-1", chatId: CHAT, version: 1, mealIds: [dish.id] })).toBe(true)
    const before = d1Scalar(db, "SELECT profile_json FROM meal_profile")
    now = late
    await handleMealCompletionCron({}, store)
    expect(d1Scalar(db, "SELECT added_count FROM meal_plan_completion")).toBe(0)
    expect(d1Scalar(db, "SELECT profile_json FROM meal_profile")).toBe(before)
    expect(await store.claimDueMealCompletion(new Set())).toBeNull()
  })

  it.each([
    ["invalid JSON", "["],
    ["a JSON string", JSON.stringify(dish.id)],
    ["an array with a non-string ID", JSON.stringify([dish.id, null])],
  ])("leaves the catalog and ledger unchanged when rejection evidence is %s", async (_case, raw) => {
    let now = open
    const { db, d1 } = createClockedD1TestDb(() => now)
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, input())
    const profileBefore = d1Scalar(db, "SELECT profile_json FROM meal_profile")
    const update = db.prepare("UPDATE meal_plan SET rejected_meal_ids_json = ? WHERE plan_id = 'plan-1'")
    update.run(raw)
    now = late
    const target = { planId: "plan-1", chatId: CHAT, weekEnd: cutoff }
    await expect(store.completeEligibleMealPlan(target)).rejects.toThrow()
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_completion")).toBe(0)
    expect(d1Scalar(db, "SELECT profile_json FROM meal_profile")).toBe(profileBefore)

    update.run(JSON.stringify([dish.id]))
    expect(await store.completeEligibleMealPlan(target)).toEqual({ added: 0, skipped: 1, invalid: 0 })
    expect(d1Scalar(db, "SELECT profile_json FROM meal_profile")).toBe(profileBefore)
  })

  it.each([true, false])("counts malformed grid entries and completes (valid cell: %s)", async (hasValidCell) => {
    let now = open
    const { db, d1 } = createClockedD1TestDb(() => now)
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    const original = input()
    await createPlan(store, original)
    const profileBefore = d1Scalar(db, "SELECT profile_json FROM meal_profile")
    const grid = {
      Mon: null,
      Tue: { ...(hasValidCell ? original.candidate.grid.Mon : { "home-lunch": null }), breakfast: { dish: 42 } },
      Wed: [],
      Thu: {
        breakfast: { dish: " " },
        "home-lunch": { ...original.candidate.grid.Mon["home-lunch"], items: 42 },
      },
    }
    db.prepare("UPDATE meal_plan_version SET candidate_json = ? WHERE plan_id = 'plan-1'").run(
      JSON.stringify({ ...original.candidate, grid }),
    )
    now = late
    const target = { planId: "plan-1", chatId: CHAT, weekEnd: cutoff }
    const counts = { added: hasValidCell ? 1 : 0, skipped: 0, invalid: hasValidCell ? 5 : 6 }
    expect(await store.completeEligibleMealPlan(target)).toEqual(counts)
    expect(d1Scalar(db, "SELECT invalid_count FROM meal_plan_completion")).toBe(counts.invalid)
    expect(await store.completeEligibleMealPlan(target)).toBeNull()
    if (hasValidCell) {
      expect((await store.loadOrCreateProfile(CHAT)).profile.mealDefinitions).toContainEqual({
        ...dish,
        status: "established",
      })
    } else {
      expect(d1Scalar(db, "SELECT profile_json FROM meal_profile")).toBe(profileBefore)
    }
  })

  it("rolls back the ledger when the catalog update fails", async () => {
    let now = open
    const { db, d1 } = createClockedD1TestDb(() => now)
    const store = createMealPlanningStore(d1)
    await store.loadOrCreateProfile(CHAT)
    await createPlan(store, input())
    now = late
    const target = { planId: "plan-1", chatId: CHAT, weekEnd: cutoff }
    db.exec(
      "CREATE TRIGGER fail_completion BEFORE UPDATE OF profile_json ON meal_profile BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    )
    await expect(store.completeEligibleMealPlan(target)).rejects.toThrow("test failure")
    expect(d1Count(db, "SELECT count(*) AS count FROM meal_plan_completion")).toBe(0)
    expect((await store.loadOrCreateProfile(CHAT)).profile.mealDefinitions).not.toContainEqual({
      ...dish,
      status: "established",
    })
    db.exec("DROP TRIGGER fail_completion")
    expect(await store.completeEligibleMealPlan(target)).toMatchObject({ added: 1 })
  })

  it("moves past repeated failures across sweeps and retries after wrapping", async () => {
    let now = open
    const store = createMealPlanningStore(createClockedD1TestDb(() => now).d1)
    const failedCount = 6
    for (let n = 0; n <= failedCount; n++) {
      const id = String(n)
      await store.loadOrCreateProfile(id)
      await createPlan(store, input({ planId: id, chatId: id }))
    }
    now = late
    const attempts: string[] = []
    const complete = store.completeEligibleMealPlan
    store.completeEligibleMealPlan = async (target) => {
      attempts.push(target.planId)
      if (target.planId !== String(failedCount)) throw new Error("persistent test failure")
      return complete(target)
    }
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await handleMealCompletionCron({}, store)
      expect(attempts).not.toContain(String(failedCount))
      expect(logged).toHaveBeenCalledWith(
        JSON.stringify({
          event: "meal-plan-completion",
          outcome: "failed",
          planId: "0",
          failureCategory: "store-error",
        }),
      )
      await handleMealCompletionCron({}, store)
      expect(attempts).toContain(String(failedCount))
      expect(attempts.filter((id) => id === "0")).toHaveLength(2)
    } finally {
      logged.mockRestore()
    }
  })
})
