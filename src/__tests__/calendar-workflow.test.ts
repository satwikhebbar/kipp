import { afterEach, beforeEach, describe, expect, it, vi as vitest } from "vitest"
import { promptForActions } from "../core/action-prompt"
import { type Env, INTERACTION_KIND } from "../core/types"
import type { ToolConversationMessage } from "../providers"
import { createTestAppDb } from "./d1-test-db"
import { sqliteInteractionRouter } from "./fixtures/interaction-router"
import { workflowTimeoutError } from "./fixtures/workflow-timeout"

vitest.mock("cloudflare:workers", () => {
  class WorkflowEntrypoint {
    env!: Env
  }
  return { WorkflowEntrypoint }
})

const mockCreateProvider = vitest.hoisted(() => vitest.fn())
const mockGenerate = vitest.hoisted(() => vitest.fn())
const mockBusyIntervals = vitest.hoisted(() => vitest.fn())
const mockListEvents = vitest.hoisted(() => vitest.fn())
const mockCreateManagedEvent = vitest.hoisted(() => vitest.fn())
const mockUpdateManagedEvent = vitest.hoisted(() => vitest.fn())
const mockReconcileManagedSeries = vitest.hoisted(() => vitest.fn())
const mockDeleteManagedEvent = vitest.hoisted(() => vitest.fn())
const mockFindManagedEvent = vitest.hoisted(() => vitest.fn())
const mockFindConflictingEvents = vitest.hoisted(() => vitest.fn())
const mockMoveExistingEvent = vitest.hoisted(() => vitest.fn())
const MockGoogleCalendarError = vitest.hoisted(
  () =>
    class GoogleCalendarError extends Error {
      readonly kind: "authorization" | "transient" | "permanent"
      constructor(message: string, kind?: "authorization" | "transient" | "permanent") {
        super(message)
        this.kind = kind ?? (message as typeof this.kind)
      }
    },
)

vitest.mock("../providers", () => ({
  createToolProvider: (...args: unknown[]) => {
    mockCreateProvider(...args)
    return { generate: mockGenerate }
  },
}))
vitest.mock("../integrations/google-calendar", () => ({
  createGoogleCalendarClient: () => ({
    getBusyIntervals: mockBusyIntervals,
    listEvents: mockListEvents,
    createManagedEvent: mockCreateManagedEvent,
    updateManagedEvent: mockUpdateManagedEvent,
    reconcileManagedSeries: mockReconcileManagedSeries,
    deleteManagedEvent: mockDeleteManagedEvent,
    findManagedEvent: mockFindManagedEvent,
    findConflictingEvents: mockFindConflictingEvents,
    moveExistingEvent: mockMoveExistingEvent,
  }),
  GoogleCalendarError: MockGoogleCalendarError,
}))

import { CalendarWorkflow } from "../calendar/workflow"

const ONE_OFF = {
  kind: "one_off" as const,
  proposal: {
    title: "Call Jamie",
    localDate: "2026-07-28",
    startTime: "19:00",
    durationMinutes: 30,
    dateIsExplicit: true,
    timeIsExplicit: true,
    classification: "ordinary" as const,
    needsClarification: false,
  },
}

const RECURRING = {
  kind: "recurring" as const,
  proposal: {
    title: "Weekly review",
    firstDate: "2026-07-28",
    dateIsExplicit: true,
    startTime: "19:00",
    timeIsExplicit: true,
    durationMinutes: 30,
    classification: "ordinary" as const,
    recurrence: { cadence: "weekly" as const, weekdays: { mode: "first_date_weekday" as const } },
    recurrenceIsExplicit: true,
    needsClarification: false,
    end: { mode: "count" as const, occurrences: 3 },
  },
}

function toolResult(messages: ToolConversationMessage[], name: string): Record<string, unknown> {
  const message = [...messages].reverse().find((candidate) => candidate.role === "tool" && candidate.name === name)
  if (message?.role !== "tool") throw new Error(`Missing ${name} result`)
  const guarded = message.output as { ok: true; output: Record<string, unknown> }
  return guarded.output
}

function queueReady(candidate: typeof ONE_OFF | typeof RECURRING): void {
  mockGenerate.mockResolvedValueOnce({
    toolCalls: [
      { id: `evaluate-${mockGenerate.mock.calls.length}`, name: "evaluate_calendar_candidate", input: candidate },
    ],
    usage: {},
  })
  mockGenerate.mockImplementationOnce(async ({ messages }: { messages: ToolConversationMessage[] }) => ({
    toolCalls: [
      {
        id: `ready-${mockGenerate.mock.calls.length}`,
        name: "ready_to_create",
        input: { planId: toolResult(messages, "evaluate_calendar_candidate").planId },
      },
    ],
    usage: {},
  }))
}

function queueChoice(candidate: typeof ONE_OFF | typeof RECURRING, message = "That time conflicts."): void {
  mockGenerate.mockResolvedValueOnce({
    toolCalls: [{ id: "evaluate-choice", name: "evaluate_calendar_candidate", input: candidate }],
    usage: {},
  })
  mockGenerate.mockImplementationOnce(async ({ messages }: { messages: ToolConversationMessage[] }) => {
    const evaluation = toolResult(messages, "evaluate_calendar_candidate") as {
      issues: Array<{ code: string }>
      options: Array<{ optionId: string }>
    }
    return {
      toolCalls: [
        {
          id: "choice",
          name: "needs_user_input",
          input: {
            message,
            reasonCodes: evaluation.issues.map((issue) => issue.code),
            interaction: { kind: "options", optionIds: evaluation.options.map((option) => option.optionId) },
          },
        },
      ],
      usage: {},
    }
  })
}

function queueQuestion(message: string, reasonCodes = ["missing_date"]): void {
  mockGenerate.mockResolvedValueOnce({
    toolCalls: [
      {
        id: "question",
        name: "needs_user_input",
        input: { message, reasonCodes, interaction: { kind: "reply" } },
      },
    ],
    usage: {},
  })
}

let nextEditId = 0
let testRouter = sqliteInteractionRouter()

function environment(): Env {
  return {
    TELEGRAM_BOT_TOKEN: "123:token",
    LLM_API_KEY: "direct-key",
    OPENROUTER_API_KEY: "router-key",
    LLM_PROVIDER: "deepseek",
    LLM_MAX_RETRIES: "0",
    GOOGLE_CALENDAR_REDIRECT_ORIGIN: "https://dev.kipp.example/",
    TELEGRAM_ALLOWED_USER_ID: "42",
    INTERACTION_ROUTER: testRouter.namespace,
    APP_DB: createTestAppDb(),
  } as unknown as Env
}

function workflowEvent(requestText = "Call Jamie on 2026-07-28 at 7pm") {
  return {
    instanceId: "calendar-workflow-1",
    payload: { chatId: "123", requestText, telegramMessageId: 456 },
  }
}

function createStep(...events: Array<{ type: string; payload?: { text: string; interactionId?: string } }>) {
  const waitForEvent = vitest.fn()
  for (const event of events) {
    if (event.type === "timeout") waitForEvent.mockRejectedValueOnce(workflowTimeoutError())
    else waitForEvent.mockResolvedValueOnce(event)
  }
  return { do: vitest.fn(async (_name: string, fn: () => unknown) => fn()), waitForEvent }
}

/** Restores serialized step results, while allowing a second runner to resume a parked wait. */
function replayStep(events: Array<{ type: string; payload?: { text: string; interactionId?: string } }> = []) {
  const cache = new Map<string, unknown>()
  const waits = new Map<string, unknown>()
  const queue = [...events]
  let announceParked: () => void = () => undefined
  const parked = new Promise<void>((resolve) => {
    announceParked = resolve
  })
  let release: (error: Error) => void = () => undefined
  let replaying = false
  const step = {
    do: vitest.fn(async (name: string, fn: () => unknown) => {
      if (!cache.has(name)) cache.set(name, structuredClone(await fn()))
      return structuredClone(cache.get(name))
    }),
    waitForEvent: vitest.fn(async (name: string) => {
      if (waits.has(name)) return structuredClone(waits.get(name))
      const event = queue.shift()
      if (event) {
        waits.set(name, structuredClone(event))
        return event
      }
      if (replaying) throw workflowTimeoutError()
      announceParked()
      return new Promise<never>((_resolve, reject) => {
        release = reject
      })
    }),
  }
  return {
    step,
    parked,
    replay: () => {
      replaying = true
    },
    finish: () => release(workflowTimeoutError()),
    cache,
  }
}

function telegramMock() {
  const telegram = vitest
    .fn()
    .mockResolvedValue({ ok: true, json: () => Promise.resolve({ result: { message_id: 1 } }) })
  vitest.stubGlobal("fetch", telegram)
  return telegram
}

async function run(step: ReturnType<typeof createStep>, requestText?: string, timeZone?: string): Promise<void> {
  const workflow = new CalendarWorkflow({} as never, {} as never)
  const env = environment()
  if (timeZone)
    env.APP_DB?.prepare("UPDATE user_profile SET timezone = ? WHERE singleton_key = 'primary'").bind(timeZone).run()
  Object.assign(workflow, { env })
  await (workflow as unknown as { run: (event: unknown, step: unknown) => Promise<void> }).run(
    workflowEvent(requestText),
    step,
  )
}

/** Starts a new edit run against the saved context from the completed generation. */
function savedEdit(text: string, openPrompt = false) {
  const registration = [...testRouter.registrations].reverse().find((r) => r.kind === INTERACTION_KIND.CALENDAR_EDIT)
  if (!registration) throw new Error("Missing saved edit registration")
  const sessionId = (registration.edit as { sessionId: string }).sessionId
  const workflow = new CalendarWorkflow({} as never, {} as never)
  Object.assign(workflow, { env: environment() })
  const event = {
    ...workflowEvent(),
    instanceId: `edit-${++nextEditId}`,
    payload: {
      ...workflowEvent().payload,
      edit: { sessionId, userId: "42", text, openPrompt },
    },
  }
  return { event, workflow }
}

/** Executes a separate edit using the latest registered baseline. */
async function editSaved(text: string, step = createStep(), openPrompt = false) {
  const { event, workflow } = savedEdit(text, openPrompt)
  await workflow.run(event as never, step as never)
  return { event, step, workflow }
}

describe("agent-centered CalendarWorkflow", () => {
  beforeEach(() => {
    vitest.useFakeTimers()
    vitest.setSystemTime(new Date("2026-07-01T00:00:00.000Z"))
    nextEditId = 0
    testRouter = sqliteInteractionRouter()
    mockCreateProvider.mockReset()
    mockGenerate.mockReset()
    mockBusyIntervals.mockReset().mockResolvedValue([])
    mockListEvents.mockReset().mockResolvedValue({ events: [], truncated: false })
    mockCreateManagedEvent.mockReset()
    mockUpdateManagedEvent.mockReset()
    mockReconcileManagedSeries.mockReset().mockResolvedValue(undefined)
    mockDeleteManagedEvent.mockReset().mockResolvedValue(undefined)
    mockFindManagedEvent.mockReset().mockResolvedValue(false)
    mockFindConflictingEvents.mockReset().mockResolvedValue([])
    mockMoveExistingEvent.mockReset().mockResolvedValue({ ok: true })
    telegramMock()
  })
  afterEach(() => {
    vitest.useRealTimers()
    vitest.unstubAllGlobals()
  })

  it("sends profile setup guidance when the owner profile cannot be loaded", async () => {
    const env = environment()
    env.APP_DB = undefined as never
    const telegram = telegramMock()
    const workflow = new CalendarWorkflow({} as never, {} as never)
    Object.assign(workflow, { env })

    await workflow.run(workflowEvent() as never, createStep() as never)

    expect(mockGenerate).not.toHaveBeenCalled()
    expect(telegram).toHaveBeenCalledWith(
      expect.stringContaining("sendMessage"),
      expect.objectContaining({ body: expect.stringContaining("Kipp profile setup is incomplete") }),
    )
  })

  it("sends profile setup guidance when the checkpoint replays an unconfigured outcome", async () => {
    const env = environment()
    const telegram = telegramMock()
    const step = createStep()
    step.do.mockResolvedValueOnce({ configured: false })
    const workflow = new CalendarWorkflow({} as never, {} as never)
    Object.assign(workflow, { env })

    await workflow.run(workflowEvent() as never, step as never)

    expect(mockGenerate).not.toHaveBeenCalled()
    expect(telegram).toHaveBeenCalledWith(
      expect.stringContaining("sendMessage"),
      expect.objectContaining({ body: expect.stringContaining("Kipp profile setup is incomplete") }),
    )
  })

  it.each([
    "notify",
    "register",
    "wait",
  ])("propagates an authorization prompt interruption during %s", async (stage) => {
    const interruption = new Error("Aborting engine: User called pause")
    const step = {
      do: vitest.fn(async (name: string, fn: () => unknown) => {
        if (name === `reconnect-${stage}`) throw interruption
        return fn()
      }),
      waitForEvent: vitest.fn().mockRejectedValue(interruption),
    }
    await expect(
      promptForActions({
        env: environment(),
        step: step as never,
        instanceId: "auth-probe",
        chatId: "123",
        version: 1,
        name: "reconnect",
        message: "Reconnect then retry",
        ttlMs: 900_000,
        actions: [["Retry", INTERACTION_KIND.CALENDAR_RETRY]],
      }),
    ).rejects.toBe(interruption)
  })

  it.each([
    "other-user",
    "other-chat",
    "unknown-session",
  ])("rejects a saved Calendar edit from %s without consuming the owner's context", async (attempt) => {
    queueReady(ONE_OFF)
    await run(createStep())
    const { event, workflow } = savedEdit("Move this to 8pm")
    const step = createStep()
    const denied = structuredClone(event)
    if (attempt === "other-user") denied.payload.edit.userId = "99"
    if (attempt === "other-chat") denied.payload.chatId = "another-chat"
    if (attempt === "unknown-session") denied.payload.edit.sessionId = "missing"
    await workflow.run(denied as never, step as never)
    expect(mockGenerate).toHaveBeenCalledTimes(2)
    expect(mockUpdateManagedEvent).not.toHaveBeenCalled()
    expect(step.do.mock.calls.map(([name]) => name)).not.toContain("calendar-edit-claim")
    queueReady(ONE_OFF)
    await workflow.run(event as never, createStep() as never)
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
  })

  it("rejects an unexpired legacy Calendar edit context without a timezone", async () => {
    const env = environment()
    const telegram = telegramMock()
    const sessionId = "legacy-edit-without-timezone"
    const resourceId = "calendar:legacy"
    const context = {
      baseline: ONE_OFF,
      messages: [],
      original: workflowEvent().payload,
      resourceId,
      // Contexts written before timezone was checkpointed have no timeZone.
    }
    const interactionRouter = env.INTERACTION_ROUTER
    if (!interactionRouter) throw new Error("Missing interaction router")
    const router = interactionRouter.get(interactionRouter.idFromName("telegram-chat:123"))
    await router.fetch("https://interaction-router/edit-context", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        resourceId,
        userId: "42",
        expiresAt: Date.now() + 60_000,
        context,
      }),
    })
    const workflow = new CalendarWorkflow({} as never, {} as never)
    Object.assign(workflow, { env })
    const event = {
      ...workflowEvent(),
      payload: {
        ...workflowEvent().payload,
        edit: { sessionId, userId: "42", text: "Move it" },
      },
    }
    const step = createStep()

    await workflow.run(event as never, step as never)

    expect(mockGenerate).not.toHaveBeenCalled()
    expect(step.do.mock.calls.map(([name]) => name)).not.toContain("calendar-edit-claim")
    expect(telegram).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(telegram.mock.calls)).toContain("This calendar edit window has ended")
  })

  it.each([
    ["one-off", ONE_OFF, false],
    ["recurring", RECURRING, false],
    ["conflict alternative", ONE_OFF, true],
    ["recurring adjustments", RECURRING, true],
  ] as const)("replays a completed %s write after plan expiry without another write or failure", async (_label, candidate, choice) => {
    const telegram = telegramMock()
    if (choice) {
      mockBusyIntervals.mockResolvedValue([{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }])
      queueChoice(candidate)
    } else queueReady(candidate)
    const harness = replayStep(
      choice
        ? [
            {
              type: "event",
              payload: {
                text:
                  candidate.kind === "recurring"
                    ? "__calendar-recurrence-adjustments__"
                    : "__calendar-conflict-alternative__",
              },
            },
          ]
        : [],
    )
    await run(harness.step)
    const providerCalls = mockGenerate.mock.calls.length
    const reads = mockBusyIntervals.mock.calls.length
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    // Expire the plan while the optional Edit wait is outstanding, then rebuild
    // the workflow with fresh locals and serialized, cached durable results.
    vitest.setSystemTime(Date.now() + 20 * 60_000)
    harness.replay()
    await run(harness.step)
    expect(mockGenerate).toHaveBeenCalledTimes(providerCalls)
    expect(mockBusyIntervals).toHaveBeenCalledTimes(reads)
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockUpdateManagedEvent).not.toHaveBeenCalled()
    expect(telegram).toHaveBeenCalledTimes(choice ? 2 : 1)
    const decisions = [...harness.cache.values()].filter(
      (value) => value && typeof value === "object" && "authorization" in value,
    ) as Array<{ ledger: { records: Array<{ status: string }>; options: Array<{ status: string }> } }>
    expect(decisions).toHaveLength(1)
    expect(
      [...decisions[0].ledger.records, ...decisions[0].ledger.options].some((record) => record.status === "used"),
    ).toBe(true)
  })

  it("does not offer conflict disclosure inside an Edit session", async () => {
    queueReady(ONE_OFF)
    await run(createStep())
    const telegram = telegramMock()
    mockBusyIntervals.mockResolvedValue([{ start: "2026-07-28T13:45:00.000Z", end: "2026-07-28T14:15:00.000Z" }])
    queueChoice(ONE_OFF)

    await editSaved("Move this to 7pm", createStep({ type: "timeout" }))

    const bodies = telegram.mock.calls
      .map(
        ([, init]) =>
          JSON.parse((init as RequestInit).body as string) as {
            reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> }
          },
      )
      .filter((body) => body.reply_markup)
    const labels = bodies
      .at(-1)
      ?.reply_markup?.inline_keyboard.flat()
      .map((button) => button.text)
    expect(labels).not.toContain("Why this busy?")
    expect(mockUpdateManagedEvent).not.toHaveBeenCalled()
  })

  it("replays clarification and authorization recovery after creation without a late no-decision message", async () => {
    queueQuestion("Which date?")
    queueReady(ONE_OFF)
    mockBusyIntervals
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new MockGoogleCalendarError("disconnected", "authorization"))
      .mockResolvedValue([])
    queueReady(ONE_OFF)
    const telegram = telegramMock()
    const harness = replayStep([
      { type: "event", payload: { text: "30 October" } },
      { type: "event", payload: { text: "__calendar-retry__" } },
    ])
    await run(harness.step)
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    const providerCalls = mockGenerate.mock.calls.length
    vitest.setSystemTime(Date.now() + 20 * 60_000)
    harness.replay()
    await run(harness.step)
    expect(mockGenerate).toHaveBeenCalledTimes(providerCalls)
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(telegram).toHaveBeenCalledTimes(3)
  })

  it("restores exact action IDs after replay, including choices with the same action kind", async () => {
    const telegram = telegramMock()
    const registrations: Array<{ interactionId: string; callbackToken: string; expiresAt: number }> = []
    const env = environment()
    env.INTERACTION_ROUTER = {
      idFromName: () => "chat",
      get: () => ({
        fetch: async (_url: unknown, init: RequestInit) => {
          registrations.push(JSON.parse(init.body as string))
          return new Response(JSON.stringify({ ok: true }))
        },
      }),
    } as unknown as Env["INTERACTION_ROUTER"]
    const cache = new Map<string, unknown>()
    const step = {
      do: vitest.fn(async (name: string, fn: () => unknown) => {
        if (!cache.has(name)) cache.set(name, structuredClone(await fn()))
        return structuredClone(cache.get(name))
      }),
      waitForEvent: vitest.fn().mockRejectedValueOnce(workflowTimeoutError()),
    }
    const options = {
      env,
      step: step as never,
      instanceId: "wf",
      chatId: "123",
      version: 1,
      name: "choices",
      message: "Pick one",
      ttlMs: 900_000,
      actions: [
        ["First", INTERACTION_KIND.CALENDAR_CONFLICT_ALTERNATIVE],
        ["Second", INTERACTION_KIND.CALENDAR_CONFLICT_ALTERNATIVE],
      ] as Array<[string, typeof INTERACTION_KIND.CALENDAR_CONFLICT_ALTERNATIVE]>,
    }
    await expect(promptForActions(options)).resolves.toEqual({ type: "timeout" })
    const original = registrations[1]
    vitest.setSystemTime(Date.now() + 20 * 60_000)
    step.waitForEvent.mockResolvedValueOnce({
      type: "telegram-reply",
      payload: { text: "__calendar-conflict-alternative__", interactionId: original.interactionId },
    })
    await expect(promptForActions(options)).resolves.toEqual({
      type: "action",
      kind: INTERACTION_KIND.CALENDAR_CONFLICT_ALTERNATIVE,
      actionIndex: 1,
    })
    expect(telegram).toHaveBeenCalledTimes(1)
    expect(registrations).toHaveLength(2)
    expect(registrations[1]).toEqual(original)
  })

  it("accepts a fresh edit run inside the confirmation window after original authorization expires", async () => {
    queueQuestion("Which date?")
    queueReady(ONE_OFF)
    queueReady(ONE_OFF)
    const start = Date.now()
    const step = createStep()
    step.waitForEvent.mockImplementationOnce(async () => {
      vitest.setSystemTime(start + 2 * 60_000)
      return { type: "telegram-reply", payload: { text: "28 July" } }
    })
    await run(step)
    expect(step.waitForEvent).toHaveBeenCalledTimes(1)
    vitest.setSystemTime(start + 16 * 60_000)
    await editSaved("Keep this time")
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
  })

  it("completes an Edit prompt without waiting or running the scheduling agent", async () => {
    queueReady(ONE_OFF)
    await run(createStep())
    const calls = mockGenerate.mock.calls.length
    const { step } = await editSaved("", createStep(), true)
    expect(step.waitForEvent).not.toHaveBeenCalled()
    expect(mockGenerate).toHaveBeenCalledTimes(calls)
    expect(testRouter.registrations.at(-1)?.kind).toBe(INTERACTION_KIND.CALENDAR_EDIT_FEEDBACK)
    expect(mockUpdateManagedEvent).not.toHaveBeenCalled()
  })

  it("rejects expired feedback and feedback for a baseline replaced by a successful edit", async () => {
    queueReady(ONE_OFF)
    queueReady(ONE_OFF)
    await run(createStep())
    const { event, workflow } = await editSaved("Keep this time")
    await workflow.run({ ...event, instanceId: "stale-edit" } as never, createStep() as never)
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
    vitest.setSystemTime(Date.now() + 16 * 60_000)
    await editSaved("Move it again")
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockGenerate).toHaveBeenCalledTimes(4)
  })

  it("rejects an edit from another user before reading context or invoking the agent", async () => {
    queueReady(ONE_OFF)
    await run(createStep())
    const registration = testRouter.registrations.at(-1)
    const workflow = new CalendarWorkflow({} as never, {} as never)
    Object.assign(workflow, { env: environment() })
    await workflow.run(
      {
        ...workflowEvent(),
        payload: {
          ...workflowEvent().payload,
          edit: {
            ...(registration?.edit as { sessionId: string }),
            userId: "other",
            openPrompt: false,
            text: "move it",
          },
        },
      } as never,
      createStep() as never,
    )
    expect(mockGenerate).toHaveBeenCalledTimes(2)
    expect(mockUpdateManagedEvent).not.toHaveBeenCalled()
  })

  it.each([
    ONE_OFF,
    RECURRING,
  ])("replays a separate edit after expiry without repeating its mutation ($kind)", async (candidate) => {
    queueReady(candidate)
    queueReady(candidate)
    await run(createStep())
    const harness = replayStep()
    const { event, workflow } = await editSaved("Keep this time", harness.step)
    vitest.setSystemTime(Date.now() + 20 * 60_000)
    harness.replay()
    await workflow.run(event as never, harness.step as never)
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockGenerate).toHaveBeenCalledTimes(4)
  })

  it("prevents overlapping calendar edits from writing from the same baseline", async () => {
    queueReady(ONE_OFF)
    queueReady(ONE_OFF)
    await run(createStep())
    let finish: () => void = () => undefined
    mockUpdateManagedEvent.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const first = editSaved("Keep this time")
    await vitest.waitFor(() => expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1))
    await editSaved("Move it elsewhere")
    expect(mockGenerate).toHaveBeenCalledTimes(4)
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
    finish()
    await first
  })

  it.each(["expired", "replaced"])("rejects context %s between load and lock acquisition", async (change) => {
    queueReady(ONE_OFF)
    await run(createStep())
    const step = createStep()
    step.do.mockImplementation(async (name, fn) => {
      if (name === "calendar-edit-claim") {
        if (change === "expired") vitest.setSystemTime(Date.now() + 16 * 60_000)
        else {
          const { createInteractionRouter } = await import("../core/interaction-router-client")
          await createInteractionRouter(testRouter.namespace, "123").saveEditContext({
            sessionId: "newer-baseline",
            resourceId: "calendar:calendar-workflow-1",
            userId: "42",
            expiresAt: Date.now() + 60_000,
            context: { replacement: true },
          })
        }
      }
      return fn()
    })
    await editSaved("Move it", step)
    expect(mockGenerate).toHaveBeenCalledTimes(2)
    expect(mockUpdateManagedEvent).not.toHaveBeenCalled()
    const { createInteractionRouter } = await import("../core/interaction-router-client")
    expect(
      await createInteractionRouter(testRouter.namespace, "123").claimEdit(
        "calendar:calendar-workflow-1",
        "next",
        "calendar",
      ),
    ).toEqual({ ok: true })
  })

  it.each([
    "calendar-agent-edit-context-0",
    "calendar-agent-save-edit-context-0",
    "calendar-agent-confirmation-0-notify",
    "calendar-agent-confirmation-0-register",
  ])("recovers an edit interrupted before %s without repeating the saved mutation", async (boundary) => {
    queueReady(ONE_OFF)
    queueReady(ONE_OFF)
    await run(createStep())
    const telegram = telegramMock()
    const harness = replayStep()
    const execute = harness.step.do.getMockImplementation()
    if (!execute) throw new Error("missing step implementation")
    let announce: () => void = () => undefined
    const interrupted = new Promise<void>((resolve) => {
      announce = resolve
    })
    let suspending = true
    harness.step.do.mockImplementation(async (name, fn) => {
      if (suspending && name === boundary) {
        announce()
        return new Promise<never>(() => undefined)
      }
      return execute(name, fn)
    })
    const { event, workflow } = savedEdit("Keep this time")
    void workflow.run(event as never, harness.step as never)
    await interrupted
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
    suspending = false
    await workflow.run(event as never, harness.step as never)
    expect(mockGenerate).toHaveBeenCalledTimes(4)
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
    expect(telegram).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(telegram.mock.calls)).not.toMatch(/couldn't|didn't return/)
    expect(testRouter.registrations.filter((r) => r.kind === INTERACTION_KIND.CALENDAR_EDIT)).toHaveLength(2)
    // The recovered confirmation has working edit authority and releases its lock.
    await editSaved("", createStep(), true)
    expect(mockGenerate).toHaveBeenCalledTimes(4)
  })

  it("still rejects a genuinely expired plan that has never been authorized or written", async () => {
    queueReady(ONE_OFF)
    const step = createStep()
    step.do.mockImplementation(async (name: string, fn: () => unknown) => {
      const result = await fn()
      if (name === "calendar-agent-session-0") vitest.setSystemTime(Date.now() + 16 * 60_000)
      return result
    })
    await run(step)
    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    expect(mockBusyIntervals).toHaveBeenCalledTimes(1)
  })

  it("revalidates and writes one exact one-off plan", async () => {
    queueReady(ONE_OFF)

    const step = createStep({ type: "timeout" })
    await run(step)

    expect(mockCreateProvider).toHaveBeenCalledWith("router-key", "openrouter", "~deepseek/deepseek-flash-latest", 0)
    expect(mockBusyIntervals).toHaveBeenCalledTimes(2)
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(step.do).toHaveBeenCalledWith("calendar-agent-revalidate-0", expect.any(Function))
    expect(mockCreateManagedEvent).toHaveBeenCalledWith(
      expect.objectContaining({ summary: "Call Jamie", start: "2026-07-28T13:30:00.000Z" }),
    )
  })

  it("creates one recurring parent and reconciles its bounded instances", async () => {
    queueReady(RECURRING)

    await run(createStep({ type: "timeout" }), "Weekly review every Tuesday at 7pm for 3 occurrences")

    expect(mockCreateManagedEvent).toHaveBeenCalledWith(
      expect.objectContaining({ recurrence: [expect.stringContaining("COUNT=3")] }),
    )
    expect(mockReconcileManagedSeries).toHaveBeenCalledWith(expect.anything(), [])
  })

  it("resumes the native transcript after one agent-authored multi-issue request", async () => {
    queueQuestion("Please provide the title, date, and a valid time.", [
      "invalid_title",
      "missing_date",
      "missing_or_invalid_time",
    ])
    queueReady(ONE_OFF)

    await run(createStep({ type: "event", payload: { text: "Call Jamie tomorrow at 7pm" } }, { type: "timeout" }))

    expect(mockGenerate.mock.calls[1]?.[0].messages).toContainEqual({
      role: "user",
      text: "Call Jamie tomorrow at 7pm",
    })
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
  })

  it("clarifies an explicit unsupported recurrence before writing instead of degrading it", async () => {
    const quarterly = {
      ...RECURRING,
      proposal: {
        ...RECURRING.proposal,
        title: "Quarterly investment review",
        firstDate: "2026-09-26",
        needsClarification: true,
      },
    }
    mockGenerate.mockResolvedValueOnce({
      toolCalls: [{ id: "evaluate-quarterly", name: "evaluate_calendar_candidate", input: quarterly }],
      usage: {},
    })
    mockGenerate.mockImplementationOnce(async ({ messages }: { messages: ToolConversationMessage[] }) => {
      const evaluation = toolResult(messages, "evaluate_calendar_candidate") as {
        issues: Array<{ code: string }>
      }
      return {
        toolCalls: [
          {
            id: "clarify-quarterly",
            name: "needs_user_input",
            input: {
              message:
                "Quarterly recurrence isn't supported. I can schedule daily, weekly, biweekly, monthly, or bimonthly within six months. Which cadence should I use?",
              reasonCodes: evaluation.issues.map((issue) => issue.code),
              interaction: { kind: "reply" },
            },
          },
        ],
        usage: {},
      }
    })
    mockGenerate.mockResolvedValueOnce({
      toolCalls: [{ id: "evaluate-weekly", name: "evaluate_calendar_candidate", input: RECURRING }],
      usage: {},
    })
    mockGenerate.mockImplementationOnce(async ({ messages }: { messages: ToolConversationMessage[] }) => ({
      toolCalls: [
        {
          id: "ready-weekly",
          name: "ready_to_create",
          input: { planId: toolResult(messages, "evaluate_calendar_candidate").planId },
        },
      ],
      usage: {},
    }))

    await run(
      createStep({ type: "event", payload: { text: "Weekly is fine" } }, { type: "timeout" }),
      "Quarterly Investment Review starting Sep 26, 11:30am for 30min",
    )

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockCreateManagedEvent).toHaveBeenCalledWith(
      expect.objectContaining({ summary: "Weekly review", recurrence: [expect.stringContaining("COUNT=3")] }),
    )
  })

  it("recovers when the provider batches a fresh evaluation with a premature handoff", async () => {
    queueQuestion("Please provide the recurrence, time, duration, and first date.", [
      "missing_date",
      "unsupported_recurrence",
    ])
    const missingDate = {
      ...RECURRING,
      proposal: { ...RECURRING.proposal, firstDate: "2026-07-04", dateIsExplicit: false },
    }
    mockGenerate.mockResolvedValueOnce({
      toolCalls: [{ id: "evaluate-missing-date", name: "evaluate_calendar_candidate", input: missingDate }],
      usage: {},
    })
    mockGenerate.mockImplementationOnce(async ({ messages }: { messages: ToolConversationMessage[] }) => {
      const evaluation = toolResult(messages, "evaluate_calendar_candidate") as { issues: Array<{ code: string }> }
      return {
        toolCalls: [
          {
            id: "ask-for-weekday",
            name: "needs_user_input",
            input: {
              message: "Which weekday should the biweekly review start on?",
              reasonCodes: evaluation.issues.map((issue) => issue.code),
              interaction: { kind: "reply" },
            },
          },
        ],
        usage: {},
      }
    })
    mockGenerate.mockResolvedValueOnce({
      toolCalls: [
        { id: "evaluate-final", name: "evaluate_calendar_candidate", input: RECURRING },
        { id: "premature-ready", name: "ready_to_create", input: { planId: "not-yet-known" } },
      ],
      usage: {},
    })
    mockGenerate.mockImplementationOnce(async ({ messages }: { messages: ToolConversationMessage[] }) => ({
      toolCalls: [
        {
          id: "ready-after-evaluation",
          name: "ready_to_create",
          input: { planId: toolResult(messages, "evaluate_calendar_candidate").planId },
        },
      ],
      usage: {},
    }))

    await run(
      createStep(
        { type: "event", payload: { text: "biweekly, 9am, 15 min, starting this week" } },
        { type: "event", payload: { text: "Saturday" } },
        { type: "timeout" },
      ),
      "Schedule a recurring review of Substack metrics",
    )

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockGenerate.mock.calls[4]?.[0].messages).toContainEqual({
      role: "tool",
      toolCallId: "premature-ready",
      name: "ready_to_create",
      output: { ok: false, category: "batching-not-allowed" },
    })
  })

  it("binds a deterministic conflict option, freshly revalidates it, and writes once", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValue(conflict)
    queueChoice(ONE_OFF, "7pm conflicts. I can offer a safe alternative.")

    await run(
      createStep({ type: "event", payload: { text: "__calendar-conflict-alternative__" } }, { type: "timeout" }),
    )

    expect(mockBusyIntervals).toHaveBeenCalledTimes(2)
    expect(mockCreateManagedEvent).toHaveBeenCalledWith(expect.objectContaining({ start: "2026-07-28T14:15:00.000Z" }))
  })

  it("renders recurring adjustment choices in authorized order with compact labels", async () => {
    mockBusyIntervals.mockResolvedValue([{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }])
    queueChoice(
      RECURRING,
      "The first occurrence conflicts. I can move only that date to 7:45 PM. Choose a button below.",
    )
    const telegram = telegramMock()

    await run(createStep({ type: "timeout" }), "Weekly review every Tuesday at 7pm for 3 occurrences")

    const request = telegram.mock.calls[0]?.[1] as RequestInit
    const body = JSON.parse(request.body as string) as {
      text: string
      reply_markup: { inline_keyboard: Array<Array<{ text: string }>> }
    }
    expect(body.reply_markup.inline_keyboard.every((row) => row.length === 1)).toBe(true)
    const labels = body.reply_markup.inline_keyboard.flat().map((button) => button.text)
    expect(body.text).not.toContain("Option ID")
    expect(labels).toEqual(["Use adjustments", "Try another time", "Why this busy?", "Cancel"])
    expect(labels?.every((label) => label.length <= 16)).toBe(true)
  })

  it.each([
    ["cancelled", { type: "event", payload: { text: "__calendar-conflict-cancel__" } }, true],
    ["expired", { type: "timeout" }, false],
  ])("acknowledges only an actual conflict cancel and never writes when %s", async (_label, interaction, ack) => {
    mockBusyIntervals.mockResolvedValue([{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }])
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(createStep(interaction))

    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    expect(mockUpdateManagedEvent).not.toHaveBeenCalled()
    const sentTexts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(sentTexts.some((text) => text.includes("Cancelled"))).toBe(ack)
  })

  it("does not silently substitute when an accepted option changes before write", async () => {
    mockBusyIntervals
      .mockResolvedValueOnce([{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }])
      .mockResolvedValueOnce([
        { start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" },
        { start: "2026-07-28T14:15:00.000Z", end: "2026-07-28T14:45:00.000Z" },
      ])
    queueChoice(ONE_OFF)
    queueQuestion("Availability changed. Please choose another time.", ["no_available_time"])

    await run(
      createStep({ type: "event", payload: { text: "__calendar-conflict-alternative__" } }, { type: "timeout" }),
    )

    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    expect(mockGenerate.mock.calls[2]?.[0].messages).toContainEqual(
      expect.objectContaining({ role: "system", text: expect.stringContaining("availability changed") }),
    )
  })

  it("passes the trusted created baseline into Edit and updates the same identity", async () => {
    queueReady(ONE_OFF)
    queueReady({ ...ONE_OFF, proposal: { ...ONE_OFF.proposal, startTime: "20:00" } })

    await run(createStep())
    await editSaved("Move it to 8pm")

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockUpdateManagedEvent.mock.calls[0]?.[0].id).toBe(mockCreateManagedEvent.mock.calls[0]?.[0].id)
    expect(mockGenerate.mock.calls[2]?.[0].messages).toContainEqual(
      expect.objectContaining({ role: "system", text: expect.stringContaining("Trusted created-event baseline") }),
    )
  })

  it("does not send a no-decision fallback after a successful write when a later edit session fails", async () => {
    queueReady(ONE_OFF)
    mockGenerate.mockResolvedValue({ toolCalls: [], usage: {}, text: "I need more information." })
    const telegram = telegramMock()

    await run(createStep())
    await editSaved("Move it to 8pm")

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    const sentTexts = telegram.mock.calls.map(
      ([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text,
    )
    expect(sentTexts).toContainEqual(expect.stringContaining("Added: Call Jamie"))
    expect(sentTexts).not.toContain(
      "The calendar agent didn't return a scheduling decision. Please retry your request.",
    )
  })

  it("reports a later update failure without claiming the original creation failed", async () => {
    queueReady(ONE_OFF)
    queueReady(ONE_OFF)
    mockUpdateManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("unavailable", "transient"))
    const telegram = telegramMock()
    await run(createStep())
    await editSaved("Move it to 8pm")
    const texts = telegram.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).text as string)
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(texts.some((text) => text.startsWith("Added:"))).toBe(true)
    expect(texts.at(-1)).toContain("couldn't complete that calendar update")
    expect(texts.some((text) => text.includes("couldn't create"))).toBe(false)
  })

  it("compensates a newly created recurring parent when reconciliation fails", async () => {
    queueReady(RECURRING)
    mockReconcileManagedSeries.mockRejectedValueOnce(new Error("reconciliation failed"))

    await run(createStep(), "Weekly review every Tuesday at 7pm for 3 occurrences")

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockDeleteManagedEvent).toHaveBeenCalledWith(mockCreateManagedEvent.mock.calls[0]?.[0].id)
  })

  it("retries only confirmation delivery after a successful write", async () => {
    queueReady(ONE_OFF)
    const telegram = vitest
      .fn()
      .mockRejectedValueOnce(new Error("delivery failed"))
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({ result: { message_id: 1 } }) })
    vitest.stubGlobal("fetch", telegram)

    await run(createStep({ type: "timeout" }))

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(telegram).toHaveBeenCalledTimes(2)
  })

  it("completes after delivering confirmation without an Edit wait", async () => {
    queueReady(RECURRING)
    const telegram = telegramMock()
    const step = createStep()
    step.waitForEvent.mockRejectedValueOnce(new Error("workflow wait failed"))

    await run(step, "Weekly review every Tuesday at 7pm for 3 occurrences")

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(telegram).toHaveBeenCalledTimes(1)
    expect(step.waitForEvent).not.toHaveBeenCalled()
    expect((telegram.mock.calls[0]?.[1] as { body?: string } | undefined)?.body).toContain("3 occurrences")
  })

  it("offers one deterministic reconnect and retries through a new agent evaluation", async () => {
    queueReady(ONE_OFF)
    mockBusyIntervals
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new MockGoogleCalendarError("disconnected", "authorization"))
      .mockResolvedValue([])
    queueReady(ONE_OFF)

    await run(createStep({ type: "event", payload: { text: "__calendar-retry__" } }, { type: "timeout" }))

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockGenerate.mock.calls[2]?.[0].messages).toContainEqual(
      expect.objectContaining({ role: "system", text: expect.stringContaining("authorization was restored") }),
    )
  })

  it("acknowledges and does not write when reconnection is cancelled", async () => {
    queueReady(ONE_OFF)
    mockBusyIntervals
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new MockGoogleCalendarError("disconnected", "authorization"))
    const telegram = telegramMock()

    await run(createStep({ type: "event", payload: { text: "__calendar-cancel__" } }))

    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    expect(mockUpdateManagedEvent).not.toHaveBeenCalled()
    const sentTexts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(sentTexts.some((text) => text.includes("Cancelled"))).toBe(true)
  })

  it("keeps dynamic request context out of the static agent instructions", async () => {
    queueQuestion("What date should I use?")

    await run(createStep({ type: "timeout" }))

    const messages = mockGenerate.mock.calls[0]?.[0].messages as ToolConversationMessage[]
    expect(messages[0]).toEqual(
      expect.objectContaining({ role: "system", text: expect.stringContaining("bounded Calendar agent") }),
    )
    expect(messages[0]).not.toEqual(expect.objectContaining({ text: expect.stringContaining("Call Jamie") }))
    expect(messages[1]).toEqual(expect.objectContaining({ role: "user", text: expect.stringContaining("Call Jamie") }))
  })

  it("stops after eight unresolved human turns without reading or writing Calendar", async () => {
    for (let turn = 0; turn < 8; turn++) queueQuestion(`Please clarify the date (${turn + 1}).`)
    const telegram = telegramMock()
    const replies = Array.from({ length: 8 }, (_, turn) => ({
      type: "event",
      payload: { text: `Still ambiguous ${turn + 1}` },
    }))

    await run(createStep(...replies))

    expect(mockGenerate).toHaveBeenCalledTimes(8)
    expect(mockBusyIntervals).not.toHaveBeenCalled()
    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    expect(telegram).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ body: expect.stringContaining("start a new request") }),
    )
  })

  it("discloses a conflict, moves one existing event, auto-creates the request, and fully undoes", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    queueChoice(ONE_OFF, "7pm conflicts. I can offer a safe alternative.")
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "event", payload: { text: "__calendar-conflict-undo__" } },
      ),
    )

    expect(mockFindConflictingEvents).toHaveBeenCalledTimes(1)
    expect(mockMoveExistingEvent.mock.calls[0]).toEqual([
      "existing-1",
      "2026-07-28T14:15:00.000Z",
      "2026-07-28T14:45:00.000Z",
      "etag-1",
    ])
    expect(mockMoveExistingEvent.mock.calls[1]).toEqual([
      "existing-1",
      "2026-07-28T13:30:00.000Z",
      "2026-07-28T14:00:00.000Z",
    ])
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockCreateManagedEvent.mock.calls[0]?.[0]).toMatchObject({
      summary: "Call Jamie",
      start: "2026-07-28T13:30:00.000Z",
      end: "2026-07-28T14:00:00.000Z",
    })
    expect(mockDeleteManagedEvent).toHaveBeenCalledWith(mockCreateManagedEvent.mock.calls[0]?.[0].id)
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("Standup (19:00–19:30)"))).toBe(true)
    expect(texts.some((text) => text.includes("Moved Standup"))).toBe(true)
    expect(texts.some((text) => text.includes("Restored Standup"))).toBe(true)
    expect(texts.every((text) => !text.includes("existing-1"))).toBe(true)
  })

  it("resolves a reschedule action by its position among multiple movable events", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict)
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
      {
        id: "existing-2",
        title: "Retro",
        start: "2026-07-28T13:45:00.000Z",
        end: "2026-07-28T14:15:00.000Z",
        allDay: false,
        etag: "etag-2",
        movable: true,
      },
    ])
    queueChoice(ONE_OFF)
    telegramMock()
    let wait = 0
    const step = {
      do: vitest.fn(async (_name: string, fn: () => unknown) => fn()),
      waitForEvent: vitest.fn(async () => {
        if (wait++ === 0) {
          const disclose = testRouter.registrations.find(
            (registration) => registration.kind === INTERACTION_KIND.CALENDAR_CONFLICT_DISCLOSE,
          )
          return {
            type: "telegram-reply",
            payload: { text: "__calendar-conflict-disclose__", interactionId: disclose?.interactionId },
          }
        }
        if (wait === 2) {
          const reschedules = testRouter.registrations.filter(
            (registration) => registration.kind === INTERACTION_KIND.CALENDAR_CONFLICT_RESCHEDULE,
          )
          return {
            type: "telegram-reply",
            payload: { text: "__calendar-conflict-reschedule__", interactionId: reschedules[1]?.interactionId },
          }
        }
        return { type: "event", payload: { text: "__calendar-conflict-move__" } }
      }),
    }

    await run(step as never)

    expect(mockMoveExistingEvent.mock.calls[0]?.[0]).toBe("existing-2")
  })

  it("rechecks the target before moving after the owner confirmation", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce([{ start: "2026-07-28T14:15:00.000Z", end: "2026-07-28T14:45:00.000Z" }])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    queueChoice(ONE_OFF)
    queueQuestion("Which time should I try?")
    telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "timeout" },
      ),
    )

    expect(mockMoveExistingEvent).not.toHaveBeenCalled()
    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
  })

  it("reserves the requested interval when suggesting a displacement target", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict)
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    queueChoice({ ...ONE_OFF, proposal: { ...ONE_OFF.proposal, durationMinutes: 120 } })
    telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "timeout" },
      ),
    )

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(1)
    const targetStart = Date.parse(mockMoveExistingEvent.mock.calls[0]?.[1] as string)
    const targetEnd = Date.parse(mockMoveExistingEvent.mock.calls[0]?.[2] as string)
    expect(
      targetEnd <= Date.parse("2026-07-28T13:30:00.000Z") || targetStart >= Date.parse("2026-07-28T15:30:00.000Z"),
    ).toBe(true)
  })

  it("routes a reply after creation through the saved Edit flow", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    queueChoice(ONE_OFF)
    queueReady({ ...ONE_OFF, proposal: { ...ONE_OFF.proposal, startTime: "20:00" } })
    telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "event", payload: { text: "Change it to 20:00" } },
      ),
    )

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockUpdateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockUpdateManagedEvent.mock.calls[0]?.[0]).toMatchObject({ start: "2026-07-28T14:30:00.000Z" })
  })

  it("resumes Undo deletion after reconnecting without repeating the restore", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockDeleteManagedEvent
      .mockRejectedValueOnce(new MockGoogleCalendarError("revoked", "authorization"))
      .mockResolvedValueOnce(undefined)
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "event", payload: { text: "__calendar-conflict-undo__" } },
        { type: "event", payload: { text: "__calendar-retry__" } },
      ),
    )

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(2)
    expect(mockDeleteManagedEvent).toHaveBeenCalledTimes(2)
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("Restored Standup to its original time and removed"))).toBe(true)
    expect(texts.some((text) => text.includes("may remain"))).toBe(false)
  })

  it("discloses a recurring conflict as disclosure-only and never offers a reschedule action", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValue(conflict)
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "series-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-series",
        movable: false,
      },
    ])
    queueChoice(RECURRING)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-cancel__" } },
      ),
      "Weekly review every Tuesday at 7pm for 3 occurrences",
    )

    expect(mockFindConflictingEvents).toHaveBeenCalledTimes(1)
    expect(mockFindConflictingEvents).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(String),
    )
    expect(mockMoveExistingEvent).not.toHaveBeenCalled()
    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    const messages = telegram.mock.calls.map(
      ([, init]) =>
        JSON.parse((init as RequestInit).body as string) as {
          text: string
          reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> }
        },
    )
    const disclosure = messages.find((candidate) => candidate.text.includes("occupied by"))
    expect(disclosure?.text).toContain("Standup (19:00–19:30)")
    const labels = disclosure?.reply_markup?.inline_keyboard.flat().map((button) => button.text)
    expect(labels).toEqual(["Try another time", "Cancel"])
    expect(messages.some((candidate) => candidate.text.includes("Cancelled"))).toBe(true)
    expect(messages.every((candidate) => !candidate.text.includes("series-1"))).toBe(true)
  })

  it("discloses a later recurring occurrence conflict instead of an availability change", async () => {
    const conflict = [{ start: "2026-08-04T13:30:00.000Z", end: "2026-08-04T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValue(conflict)
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "series-2",
        title: "Standup",
        start: "2026-08-04T13:30:00.000Z",
        end: "2026-08-04T14:00:00.000Z",
        allDay: false,
        etag: "etag-series",
        movable: false,
      },
    ])
    queueChoice(RECURRING)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-cancel__" } },
      ),
      "Weekly review every Tuesday at 7pm for 3 occurrences",
    )

    expect(mockFindConflictingEvents).toHaveBeenCalledTimes(1)
    expect(mockFindConflictingEvents).toHaveBeenCalledWith(
      "2026-08-03T18:30:00.000Z",
      "2026-08-04T18:30:00.000Z",
      "2026-08-04T13:30:00.000Z",
      "2026-08-04T14:00:00.000Z",
    )
    expect(mockMoveExistingEvent).not.toHaveBeenCalled()
    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    const messages = telegram.mock.calls.map(
      ([, init]) =>
        JSON.parse((init as RequestInit).body as string) as {
          text: string
          reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> }
        },
    )
    const disclosure = messages.find((candidate) => candidate.text.includes("occupied by"))
    expect(disclosure?.text).toContain("Standup (19:00–19:30)")
    const labels = disclosure?.reply_markup?.inline_keyboard.flat().map((button) => button.text)
    expect(labels).toEqual(["Try another time", "Cancel"])
    expect(messages.some((candidate) => candidate.text.includes("Availability changed"))).toBe(false)
  })

  it("discloses multiple conflicting recurring occurrences as one dated aggregate", async () => {
    const conflict = [
      { start: "2026-08-04T13:30:00.000Z", end: "2026-08-04T14:00:00.000Z" },
      { start: "2026-08-18T13:30:00.000Z", end: "2026-08-18T14:00:00.000Z" },
    ]
    mockBusyIntervals.mockResolvedValue(conflict)
    mockFindConflictingEvents.mockResolvedValueOnce([
      {
        id: "series-a",
        title: "Standup",
        start: "2026-08-04T13:30:00.000Z",
        end: "2026-08-04T14:00:00.000Z",
        allDay: false,
        etag: "etag-series",
        movable: false,
      },
    ])
    mockFindConflictingEvents.mockResolvedValueOnce([
      {
        id: "series-b",
        title: "Retro",
        start: "2026-08-18T13:30:00.000Z",
        end: "2026-08-18T14:00:00.000Z",
        allDay: false,
        etag: "etag-series",
        movable: false,
      },
    ])
    queueChoice({
      ...RECURRING,
      proposal: { ...RECURRING.proposal, end: { mode: "count" as const, occurrences: 5 } },
    })
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-cancel__" } },
      ),
      "Weekly review every Tuesday at 7pm for 5 occurrences",
    )

    expect(mockFindConflictingEvents).toHaveBeenCalledTimes(2)
    expect(mockMoveExistingEvent).not.toHaveBeenCalled()
    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    const messages = telegram.mock.calls.map(
      ([, init]) =>
        JSON.parse((init as RequestInit).body as string) as {
          text: string
          reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> }
        },
    )
    const disclosure = messages.find((candidate) => candidate.text.includes("occupied by"))
    expect(disclosure?.text).toContain("Standup (2026-08-04 19:00–19:30)")
    expect(disclosure?.text).toContain("Retro (2026-08-18 19:00–19:30)")
    const labels = disclosure?.reply_markup?.inline_keyboard.flat().map((button) => button.text)
    expect(labels).toEqual(["Try another time", "Cancel"])
    expect(messages.every((candidate) => !candidate.text.includes("series-a"))).toBe(true)
    expect(messages.every((candidate) => !candidate.text.includes("series-b"))).toBe(true)
  })

  it("keeps an all-day civil date in a dated disclosure across negative offsets", async () => {
    mockBusyIntervals.mockResolvedValue([
      { start: "2026-07-29T02:00:00.000Z", end: "2026-07-29T02:30:00.000Z" },
      { start: "2026-08-05T02:00:00.000Z", end: "2026-08-05T02:30:00.000Z" },
      { start: "2026-08-12T02:00:00.000Z", end: "2026-08-12T02:30:00.000Z" },
    ])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "all-day-1",
        title: "Holiday",
        start: "2026-07-28",
        end: "2026-07-29",
        allDay: true,
        etag: "etag-all",
        movable: false,
      },
    ])
    queueChoice(RECURRING)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-cancel__" } },
      ),
      "Weekly review every Tuesday at 7pm for 3 occurrences",
      "America/Los_Angeles",
    )

    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("Holiday (2026-07-28 all day)"))).toBe(true)
    expect(texts.some((text) => text.includes("2026-07-27"))).toBe(false)
  })

  it("discloses non-movable events without a reschedule action and cancels cleanly", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValue(conflict)
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "all-day-1",
        title: "Holiday",
        start: "2026-07-28",
        end: "2026-07-29",
        allDay: true,
        etag: "etag-all",
        movable: false,
      },
    ])
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-cancel__" } },
      ),
    )

    expect(mockFindConflictingEvents).toHaveBeenCalledTimes(1)
    expect(mockMoveExistingEvent).not.toHaveBeenCalled()
    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("Holiday (all day)"))).toBe(true)
    expect(texts.some((text) => text.includes("Cancelled"))).toBe(true)
    expect(texts.some((text) => text.includes("existing-1") || text.includes("all-day-1"))).toBe(false)
  })

  it("compensates when the auto-created request fails after the move verified", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockCreateManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("create failed", "permanent"))
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
      ),
    )

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(2)
    expect(mockMoveExistingEvent.mock.calls[1]).toEqual([
      "existing-1",
      "2026-07-28T13:30:00.000Z",
      "2026-07-28T14:00:00.000Z",
    ])
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't create your block"))).toBe(true)
  })

  it("restores the moved event before surfacing an authorization failure during create", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockCreateManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("disconnected", "authorization"))
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
      ),
    )

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(2)
    expect(mockMoveExistingEvent.mock.calls[1]).toEqual([
      "existing-1",
      "2026-07-28T13:30:00.000Z",
      "2026-07-28T14:00:00.000Z",
    ])
    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't create your block, so I restored Standup"))).toBe(true)
  })

  it("reconciles an ambiguous create before restoring the displaced event", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockCreateManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("ambiguous", "transient"))
    mockFindManagedEvent.mockResolvedValueOnce(false)
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
      ),
    )

    expect(mockDeleteManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(2)
    expect(mockMoveExistingEvent.mock.calls[1]).toEqual([
      "existing-1",
      "2026-07-28T13:30:00.000Z",
      "2026-07-28T14:00:00.000Z",
    ])
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't create your block, so I restored Standup"))).toBe(true)
  })

  it("does not restore the displaced event when the managed create cannot be reconciled", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockCreateManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("ambiguous", "transient"))
    mockDeleteManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("delete failed", "permanent"))
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
      ),
    )

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(1)
    expect(mockFindManagedEvent).not.toHaveBeenCalled()
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't confirm whether your new block was created"))).toBe(true)
    expect(texts.some((text) => text.includes("left Standup"))).toBe(true)
    expect(texts.some((text) => text.includes("Restored Standup"))).toBe(false)
  })

  it("lets a workflow interruption during create escape without compensating", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockCreateManagedEvent.mockRejectedValueOnce(new Error("Aborting engine: User called pause"))
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await expect(
      run(
        createStep(
          { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
          { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
          { type: "event", payload: { text: "__calendar-conflict-move__" } },
        ),
      ),
    ).rejects.toThrow("Aborting engine: User called pause")

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(1)
    expect(mockDeleteManagedEvent).not.toHaveBeenCalled()
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't create your block"))).toBe(false)
    expect(texts.some((text) => text.includes("couldn't confirm whether your new block"))).toBe(false)
  })

  it("lets a workflow interruption during create reconciliation escape without restoring", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockCreateManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("create failed", "permanent"))
    mockDeleteManagedEvent.mockRejectedValueOnce(new Error("Aborting engine: Grace period complete"))
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await expect(
      run(
        createStep(
          { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
          { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
          { type: "event", payload: { text: "__calendar-conflict-move__" } },
        ),
      ),
    ).rejects.toThrow("Aborting engine: Grace period complete")

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(1)
    expect(mockDeleteManagedEvent).toHaveBeenCalledTimes(1)
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't create your block"))).toBe(false)
    expect(texts.some((text) => text.includes("couldn't confirm whether your new block"))).toBe(false)
  })

  it("resumes revalidation after reconnect instead of restoring", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new MockGoogleCalendarError("expired", "authorization"))
      .mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "event", payload: { text: "__calendar-retry__" } },
      ),
    )

    expect(mockCreateManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(1)
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("Reconnect, then tap Retry"))).toBe(true)
  })

  it("restores the moved event when revalidation fails after the move checkpoint", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new MockGoogleCalendarError("unavailable", "permanent"))
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
      ),
    )

    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(2)
    expect(mockMoveExistingEvent.mock.calls[1]).toEqual([
      "existing-1",
      "2026-07-28T13:30:00.000Z",
      "2026-07-28T14:00:00.000Z",
    ])
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't create your block, so I restored Standup"))).toBe(true)
  })

  it("does not restore when revalidation authorization reconnect is declined", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new MockGoogleCalendarError("revoked", "authorization"))
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "event", payload: { text: "__calendar-cancel__" } },
      ),
    )

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(1)
    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    expect(mockDeleteManagedEvent).not.toHaveBeenCalled()
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("Reconnect, then tap Retry"))).toBe(true)
    expect(
      texts.some(
        (text) => text.includes("I moved Standup to") && text.includes("couldn't create your block or restore it"),
      ),
    ).toBe(true)
    expect(texts.some((text) => text.includes("couldn't create your block, so I restored"))).toBe(false)
  })

  it("resumes reconciliation after reconnect when authorization remains revoked", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockCreateManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("revoked", "authorization"))
    mockDeleteManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("revoked", "authorization"))
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "event", payload: { text: "__calendar-retry__" } },
      ),
    )

    expect(mockDeleteManagedEvent).toHaveBeenCalledTimes(2)
    expect(mockFindManagedEvent).toHaveBeenCalledTimes(1)
    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(2)
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't create your block, so I restored Standup"))).toBe(true)
  })

  it("reports the unresolved state without restoring when reconnection is declined", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict).mockResolvedValueOnce([])
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockCreateManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("revoked", "authorization"))
    mockDeleteManagedEvent.mockRejectedValueOnce(new MockGoogleCalendarError("revoked", "authorization"))
    queueChoice(ONE_OFF)
    const telegram = telegramMock()

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "event", payload: { text: "__calendar-cancel__" } },
      ),
    )

    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(1)
    const texts = telegram.mock.calls
      .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text)
      .filter(Boolean)
    expect(texts.some((text) => text.includes("couldn't confirm whether your new block was created"))).toBe(true)
    expect(texts.some((text) => text.includes("couldn't create your block, so I restored"))).toBe(false)
  })

  it("surfaces a safe availability-changed outcome on a 412 precondition-failed move", async () => {
    const conflict = [{ start: "2026-07-28T13:30:00.000Z", end: "2026-07-28T14:00:00.000Z" }]
    mockBusyIntervals.mockResolvedValue(conflict)
    mockFindConflictingEvents.mockResolvedValue([
      {
        id: "existing-1",
        title: "Standup",
        start: "2026-07-28T13:30:00.000Z",
        end: "2026-07-28T14:00:00.000Z",
        allDay: false,
        etag: "etag-1",
        movable: true,
      },
    ])
    mockMoveExistingEvent.mockResolvedValueOnce({ ok: false, reason: "precondition-failed" })
    queueChoice(ONE_OFF)
    queueQuestion("Availability changed. Please choose another time.", ["no_available_time"])

    await run(
      createStep(
        { type: "event", payload: { text: "__calendar-conflict-disclose__" } },
        { type: "event", payload: { text: "__calendar-conflict-reschedule__" } },
        { type: "event", payload: { text: "__calendar-conflict-move__" } },
        { type: "timeout" },
      ),
    )

    expect(mockCreateManagedEvent).not.toHaveBeenCalled()
    expect(mockMoveExistingEvent).toHaveBeenCalledTimes(1)
    expect(mockGenerate.mock.calls[2]?.[0].messages).toContainEqual(
      expect.objectContaining({ role: "system", text: expect.stringContaining("availability changed") }),
    )
  })
})
