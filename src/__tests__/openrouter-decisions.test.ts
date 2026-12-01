import { beforeEach, describe, expect, it, vi } from "vitest"
import { createEasyBuyClassifier } from "../meal-planning/easy-buy-classifier"
import { ToolProviderProtocolError, type ToolProviderRequestEvent, ToolProviderTimeoutError } from "../providers/llm"
import { createOpenRouterDecisionsClient } from "../providers/openrouter-decisions"

const mockFetch = vi.hoisted(() => vi.fn())
vi.stubGlobal("fetch", mockFetch)

const NOUL_QUESTIONS = { is_ordinary: { type: "noul" as const, instructions: "Is it ordinary?" } }

describe("OpenRouter Decisions client", () => {
  beforeEach(() => mockFetch.mockReset())

  it("posts the decisions request and reads the returned cost", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          id: "gen-dec-1",
          model: "openai/gpt-6-luna-decisions-20261006",
          provider: "OpenAI",
          answers: { is_ordinary: { type: "noul", noul: 0.96 } },
          usage: { input_tokens: 120, output_tokens: 0, cost: 0.000012 },
        }),
    })
    const events: ToolProviderRequestEvent[] = []
    const client = createOpenRouterDecisionsClient("key", undefined, { onRequestEvent: (event) => events.push(event) })
    const result = await client.decide({ state: "policy", questions: NOUL_QUESTIONS })
    expect(result.answers.is_ordinary).toEqual({ type: "noul", noul: 0.96 })
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 0, costUsd: 0.000012 })
    expect(result.model).toBe("openai/gpt-6-luna-decisions-20261006")
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://openrouter.ai/api/alpha/decisions")
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer key")
    const body = JSON.parse(init.body as string)
    expect(body).toMatchObject({ model: "openai/gpt-6-luna-decisions", state: "policy" })
    expect(body.questions.is_ordinary.type).toBe("noul")
    expect(events.at(-1)).toMatchObject({ phase: "parsed", inputTokens: 120, outputTokens: 0 })
  })

  it("parses choice and score answers with optional probabilities", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          answers: {
            team: { type: "choice", choice: "payments", probabilities: { payments: 0.8, other: 0.2 }, confidence: 0.6 },
            urgency: { type: "score", score: 1.99, legend: { 0: "low", 1: "high" }, probabilities: { 0: 0, 1: 1 } },
          },
          usage: {},
        }),
    })
    const client = createOpenRouterDecisionsClient("key")
    const result = await client.decide({
      state: { ticket: "x" },
      questions: {
        team: { type: "choice", instructions: "Which team?", criteria: { payments: "billing", other: "none" } },
        urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "high"] },
      },
    })
    expect(result.usage.costUsd).toBeNull()
    expect(result.answers.team).toEqual({
      type: "choice",
      choice: "payments",
      probabilities: { payments: 0.8, other: 0.2 },
      confidence: 0.6,
    })
    expect(result.answers.urgency).toEqual({
      type: "score",
      score: 1.99,
      legend: { 0: "low", 1: "high" },
      probabilities: { 0: 0, 1: 1 },
    })
  })

  it("retains a valid verdict when another requested answer is omitted", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          answers: { easy_buy_0: { type: "noul", noul: 0.99 } },
          usage: { input_tokens: 8, output_tokens: 2, cost: 0.001 },
        }),
    })
    const classifier = createEasyBuyClassifier(createOpenRouterDecisionsClient("key"))
    const result = await classifier.classify(
      ["carrot"],
      [{ day: "Mon", slot: "snack1", dish: "banana", ingredients: ["banana"], drySlot: true }],
    )

    expect(result.nonOrdinaryEasyBuys).toEqual([])
    expect(result.unverifiedPackedMeals).toMatchObject([{ dish: "banana", slot: "snack1" }])
    expect(result.usage).toEqual({ inputTokens: 8, outputTokens: 2, costUsd: 0.001 })
  })

  it("treats a missing answers object as a protocol error", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ usage: {} }),
    })
    const client = createOpenRouterDecisionsClient("key")
    await expect(client.decide({ state: "policy", questions: NOUL_QUESTIONS })).rejects.toThrow(
      "OpenRouter Decisions returned no answers",
    )
  })

  it.each([
    "<html>unexpected response</html>",
    "null",
    "[]",
  ])("reports malformed 200 responses as protocol failures", async (body) => {
    mockFetch.mockResolvedValueOnce(new Response(body))
    const events: ToolProviderRequestEvent[] = []
    const client = createOpenRouterDecisionsClient("key", undefined, { onRequestEvent: (event) => events.push(event) })
    await expect(client.decide({ state: "policy", questions: NOUL_QUESTIONS })).rejects.toBeInstanceOf(
      ToolProviderProtocolError,
    )
    expect(events.at(-1)).toMatchObject({ phase: "failed", status: 200, failureCategory: "protocol-error" })
  })

  it("preserves transport errors while reading a successful response body", async () => {
    const failure = new TypeError("connection reset")
    mockFetch.mockResolvedValueOnce(
      new Response(new ReadableStream({ start: (controller) => controller.error(failure) })),
    )
    const client = createOpenRouterDecisionsClient("key")
    await expect(client.decide({ state: "policy", questions: NOUL_QUESTIONS })).rejects.toBe(failure)
  })

  it("preserves timeouts while reading a successful response body", async () => {
    mockFetch.mockImplementationOnce(async (_url, init: RequestInit) => ({
      ok: true,
      status: 200,
      json: () =>
        new Promise((_resolve, reject) => {
          init.signal?.throwIfAborted()
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
        }),
    }))
    const events: ToolProviderRequestEvent[] = []
    const client = createOpenRouterDecisionsClient("key", undefined, {
      requestTimeoutMs: 20,
      onRequestEvent: (event) => events.push(event),
    })
    await expect(client.decide({ state: "policy", questions: NOUL_QUESTIONS })).rejects.toBeInstanceOf(
      ToolProviderTimeoutError,
    )
    expect(events.at(-1)).toMatchObject({ phase: "failed", status: 200, failureCategory: "timeout" })
  })

  it("treats a non-record answers container as a protocol error", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ answers: [], usage: {} }),
    })
    const client = createOpenRouterDecisionsClient("key")
    await expect(client.decide({ state: "policy", questions: NOUL_QUESTIONS })).rejects.toThrow(
      "OpenRouter Decisions returned no answers",
    )
  })

  it.each([null, false])("treats a present invalid answer (%s) as a protocol error", async (invalidAnswer) => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ answers: { is_ordinary: invalidAnswer }, usage: {} }),
    })
    const client = createOpenRouterDecisionsClient("key")
    await expect(client.decide({ state: "policy", questions: NOUL_QUESTIONS })).rejects.toThrow(
      'OpenRouter Decisions answer "is_ordinary" is malformed',
    )
  })

  it("treats a wrong-type answer as a protocol error", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ answers: { is_ordinary: { type: "score", score: 1 } }, usage: {} }),
    })
    const client = createOpenRouterDecisionsClient("key")
    await expect(client.decide({ state: "policy", questions: NOUL_QUESTIONS })).rejects.toThrow(
      /has an unexpected type/,
    )
  })

  it("surfaces an HTTP failure as a typed provider error", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: () => Promise.resolve({ error: { message: "rate limited" } }),
    })
    const client = createOpenRouterDecisionsClient("key")
    await expect(client.decide({ state: "policy", questions: NOUL_QUESTIONS })).rejects.toThrow(
      "OpenRouter tool request failed (429)",
    )
  })
})
