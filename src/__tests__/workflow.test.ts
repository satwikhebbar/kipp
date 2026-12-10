import { describe, expect, it, vi } from "vitest"
import { TranscriptTooLargeError } from "../core/conversation"
import type { Env } from "../core/types"
import { createTestAppDb } from "./d1-test-db"
import { workflowTimeoutError } from "./fixtures/workflow-timeout"

vi.mock("cloudflare:workers", () => {
  class WorkflowEntrypoint {
    env!: Env
    ctx!: unknown
  }
  return { WorkflowEntrypoint }
})

const mockCreateGenerator = vi.hoisted(() => vi.fn())
const mockProviderSelection = vi.hoisted(() => vi.fn())
vi.mock("../providers", () => ({
  createToolProvider: (...args: unknown[]) => {
    mockProviderSelection(...args)
    return {
      generate: async (input: {
        messages: Array<
          | { role: string; text: string }
          | { role: "assistant"; toolCalls: Array<{ input: { response?: string; post?: string } }> }
          | { role: "tool" }
        >
      }) => {
        const messages = input.messages.flatMap((message) => {
          if (message.role === "tool") return []
          if ("toolCalls" in message)
            return [{ role: "assistant", content: message.toolCalls[0]?.input.response ?? "" }]
          if ("text" in message) return [{ role: message.role, content: message.text }]
          return []
        })
        let response = await mockCreateGenerator({ messages })
        while (
          typeof response?.text === "string" &&
          response.text.trim().startsWith("[") &&
          response.text.includes('"passed"')
        )
          response = await mockCreateGenerator({ messages })
        if (response?.toolCalls) return response
        return {
          toolCalls: [
            {
              id: crypto.randomUUID(),
              name: "submit_linkedin_response",
              input: { response: response.text, post: response.text },
            },
          ],
          usage: response.usage,
        }
      },
    }
  },
}))

const mockAssertStepOutputSize = vi.hoisted(() => vi.fn((v: unknown) => v))
vi.mock("../core/conversation", async () => {
  const actual = await vi.importActual("../core/conversation")
  return {
    ...actual,
    appendAssistant: (msgs: unknown[], content: string) => [...(msgs as unknown[]), { role: "assistant", content }],
    appendHumanFeedback: (msgs: unknown[], feedback: string) => [
      ...(msgs as unknown[]),
      { role: "user", content: feedback },
    ],
    assertStepOutputSize: mockAssertStepOutputSize,
  }
})

import { PipelineWorkflow, remainingFeedbackTimeoutSeconds, resolveFeedbackDeadline } from "../linkedin/workflow"

function b64(s: string): string {
  const bytes = new TextEncoder().encode(s)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const STYLE_PROMPT = "Professional tone."

interface HarnessPage {
  id: string
  kippId: number
  title: string
  status: string
  source: string
  markdown: string
  chatId?: string
}

function pageJson(page: HarnessPage) {
  const properties: Record<string, unknown> = {
    "Kipp ID": { unique_id: { prefix: null, number: page.kippId } },
    Status: { status: { name: page.status } },
    Source: { select: { name: page.source } },
    Title: { title: [{ type: "text", text: { content: page.title } }] },
  }
  if (page.chatId) properties["Chat ID"] = { rich_text: [{ type: "text", text: { content: page.chatId } }] }
  return {
    object: "page",
    id: page.id,
    created_time: "2026-07-01T12:00:00Z",
    last_edited_time: "2026-07-02T12:00:00Z",
    properties,
  }
}

/** Builds a fetch mock that routes GitHub prompt reads, Notion page/markdown/PATCH, Telegram, and LinkedIn. */
function buildFetch(pages: HarnessPage[], opts: { linkedinStatus?: number; linkedinBody?: string } = {}) {
  const state = pages.map((page) => ({ ...page }))
  const patches: { pageId: string; body: Record<string, unknown> }[] = []
  const telegramTexts: string[] = []
  const linkedinDrafts: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const ok = (body: unknown, status = 200) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      })
    if (url.includes("api.notion.com")) {
      const md = url.match(/\/v1\/pages\/([^/]+)\/markdown$/)
      if (md) {
        const page = state.find((p) => p.id === md[1])
        if (!page) return ok({ message: "object_not_found" }, 404)
        return ok({
          object: "page_markdown",
          id: page.id,
          markdown: page.markdown,
          truncated: false,
          unknown_block_ids: [],
        })
      }
      const pageMatch = url.match(/\/v1\/pages\/([^/]+)$/)
      if (pageMatch) {
        const page = state.find((p) => p.id === pageMatch[1])
        if (!page) return ok({ message: "object_not_found" }, 404)
        if (init?.method === "PATCH") {
          const body = JSON.parse((init.body as string) ?? "{}") as Record<string, unknown>
          patches.push({ pageId: page.id, body })
          const status = (body.properties as Record<string, { status?: { name?: string } }>)?.Status?.status?.name
          if (status) page.status = status
          return ok({ object: "page", id: page.id })
        }
        return ok(pageJson(page))
      }
    }
    if (url.includes("api.github.com")) {
      const path = url.split("/contents/")[1] ?? ""
      const content = path === "style-prompt.md" ? STYLE_PROMPT : ""
      return ok({ content: b64(content), sha: "s1", encoding: "base64" })
    }
    if (url.includes("api.telegram.org")) {
      const body = JSON.parse((init?.body as string) ?? "{}") as { text?: string }
      telegramTexts.push(body.text ?? "")
      return ok({ ok: true, result: { message_id: 100 } })
    }
    if (url.includes("api.linkedin.com")) {
      const body = JSON.parse((init?.body as string) ?? "{}") as {
        specificContent?: { "com.linkedin.ugc.ShareContent"?: { shareCommentary?: { text?: string } } }
      }
      const shareCommentary = body.specificContent?.["com.linkedin.ugc.ShareContent"]?.shareCommentary
      if (shareCommentary?.text) linkedinDrafts.push(shareCommentary.text)
      return ok(
        opts.linkedinBody ?? { id: "urn:li:draft:123", "x-restli-id": "urn:li:draft:123" },
        opts.linkedinStatus ?? 201,
      )
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
  return { fetchMock, patches, telegramTexts, linkedinDrafts }
}

function mockEnv(): Env {
  return {
    GITHUB_PAT: "pat",
    DATA_REPO_OWNER: "o",
    DATA_REPO_NAME: "r",
    LLM_API_KEY: "key",
    LLM_PROVIDER: "gemini",
    OPENROUTER_API_KEY: "openrouter-key",
    APP_DB: createTestAppDb({ authorUrn: "urn:li:person:123" }),
    POSTING_CADENCE_DAYS: "7",
    TELEGRAM_BOT_TOKEN: "123:token",
    TELEGRAM_WEBHOOK_SECRET: "secret",
    TELEGRAM_ALLOWED_USER_ID: "42",
    LINKEDIN_CLIENT_ID: "",
    LINKEDIN_CLIENT_SECRET: "",
    LINKEDIN_ACCESS_TOKEN: "",
    WAIT_FOR_FEEDBACK_HOURS: "168",
    NOTION_API_KEY: "secret",
    NOTION_FREE_TIER: "false",
    TOKEN_VAULT: {
      idFromName: () => "mock-do-id",
      get: () => ({ fetch: () => Promise.resolve(new Response(JSON.stringify({ tokens: null }))) }),
    } as never,
    INTERACTION_ROUTER: {
      idFromName: () => "mock-router-id",
      get: () => ({ fetch: () => Promise.resolve(new Response(JSON.stringify({ ok: true }))) }),
    } as never,
    IDEA_INGEST: {
      idFromName: () => "mock-ingest-id",
      get: () => ({ fetch: () => Promise.resolve(new Response(JSON.stringify({ ok: true }))) }),
    } as never,
    TOKEN_ENCRYPTION_KEY_IDS: "test-key",
    ACCESS_TEAM: "test-team",
    ACCESS_AUDIENCE: "test-aud",
    ACCESS_ADMIN_EMAILS: "admin@test.com",
    PIPELINE_WORKFLOW: {} as never,
  }
}

const BASE_PAGE: HarnessPage = {
  id: "page_1",
  kippId: 1,
  title: "Test idea",
  status: "raw",
  source: "manual",
  markdown: "Body content",
  chatId: "42",
}

function patchedStatuses(patches: { body: Record<string, unknown> }[]): string[] {
  return patches.map((p) => {
    const props = p.body.properties as { Status?: { status?: { name?: string } } } | undefined
    return props?.Status?.status?.name ?? ""
  })
}

describe("PipelineWorkflow", () => {
  const stepDo = vi.fn()
  const waitForEvent = vi.fn()

  function testRun() {
    stepDo.mockReset()
    stepDo.mockImplementation(async (_name: string, fn: () => unknown) => fn())
    waitForEvent.mockReset()
    mockProviderSelection.mockReset()
    mockCreateGenerator.mockReset()
    mockAssertStepOutputSize.mockReset()
  }

  function makeStep() {
    const authorizedWait = (...args: Parameters<typeof waitForEvent>) =>
      waitForEvent(...args).then((reply: { type: string; payload?: unknown } | null | undefined) =>
        reply && reply.type !== "timeout"
          ? { ...reply, payload: { ...(reply.payload as Record<string, unknown>), userId: 42 } }
          : reply,
      )
    return { do: stepDo, waitForEvent: authorizedWait, sleep: vi.fn(), sleepUntil: vi.fn() }
  }

  function makeEvent() {
    return {
      payload: {
        pageId: "page_1",
        ideaId: "1",
        source: "manual",
        identity: { profileId: "profile-test", telegramBotId: "123", ownerTelegramId: "42" },
      },
      instanceId: "wf-1",
      timestamp: new Date(),
      workflowName: "",
    }
  }

  it("caps the feedback session before Cloudflare's twelve-hour workflow limit", () => {
    const startedAt = Date.UTC(2026, 7, 29, 9, 1, 15)
    const deadline = resolveFeedbackDeadline(startedAt, "12")

    expect(deadline - startedAt).toBe(11 * 60 * 60 * 1_000 + 45 * 60 * 1_000)
    expect(resolveFeedbackDeadline(startedAt, "168")).toBe(deadline)
    expect(resolveFeedbackDeadline(startedAt, "0.5") - startedAt).toBe(30 * 60 * 1_000)
    expect(remainingFeedbackTimeoutSeconds(deadline, startedAt)).toBe(11 * 60 * 60 + 45 * 60)
  })

  it("generates a draft, notifies, and asks to reconnect when approving without LinkedIn configured", async () => {
    const responses = [{ text: "My draft content", usage: { inputTokens: 5, outputTokens: 3 } }]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__", setupOrigin: "https://bot.example" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__linkedin-cancel__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(stepDo).toHaveBeenCalledWith("generate", expect.any(Function))
    expect(stepDo).toHaveBeenCalledWith("notify", expect.any(Function))
    expect(stepDo).toHaveBeenCalledWith("linkedin-publish-0-0", expect.any(Function))
    const reconnectMsg = telegramTexts.find((t) => t.startsWith("LinkedIn authorization is missing or expired."))
    expect(reconnectMsg).toBeDefined()
    expect(reconnectMsg).toContain("https://bot.example/setup/linkedin")
    expect(stepDo).toHaveBeenCalledWith("notify-publish-cancelled-0", expect.any(Function))
  })

  it("publishes after the operator authorizes LinkedIn and taps Retry", async () => {
    const responses = [{ text: "My draft content", usage: { inputTokens: 5, outputTokens: 3 } }]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, linkedinDrafts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)

    const wf = new PipelineWorkflow({} as never, {} as never)
    const env = {
      ...mockEnv(),
      ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
      LINKEDIN_ACCESS_TOKEN: "",
      LINKEDIN_CLIENT_ID: "client-id",
      LINKEDIN_CLIENT_SECRET: "client-secret",
      DEPLOYMENT_ENV: "development",
    }
    Object.assign(wf, { env })
    waitForEvent
      .mockImplementationOnce(async () => ({ type: "event", payload: { text: "__approve__" } }))
      .mockImplementationOnce(async () => {
        env.LINKEDIN_ACCESS_TOKEN = "valid-token"
        return { type: "event", payload: { text: "__linkedin-retry__" } }
      })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(stepDo).toHaveBeenCalledWith("linkedin-publish-0-0", expect.any(Function))
    expect(stepDo).toHaveBeenCalledWith("linkedin-publish-0-1", expect.any(Function))
    expect(linkedinDrafts).toEqual(["My draft content"])
  })

  it("restores a previously approved publication on replay after the feedback deadline", async () => {
    testRun()
    mockCreateGenerator.mockResolvedValueOnce({ text: "Approved draft", usage: { inputTokens: 5, outputTokens: 3 } })
    const { fetchMock, linkedinDrafts, patches, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    const cache = new Map<string, unknown>()
    stepDo.mockImplementation(async (name: string, fn: () => unknown) => {
      if (!cache.has(name)) cache.set(name, structuredClone(await fn()))
      return structuredClone(cache.get(name))
    })
    waitForEvent.mockResolvedValue({ type: "telegram-reply", payload: { text: "__approve__" } })
    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
        LINKEDIN_ACCESS_TOKEN: "valid-token",
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        DEPLOYMENT_ENV: "development",
      },
    })
    const event = makeEvent()
    const runner = wf as unknown as { run: (event: unknown, step: unknown) => Promise<{ outcome: string }> }
    const first = await runner.run(event, makeStep())
    expect(first.outcome).toBe("published")
    const messages = telegramTexts.length
    const patchCount = patches.length
    const clock = vi.spyOn(Date, "now").mockReturnValue(event.timestamp.getTime() + 2 * 86_400_000)
    try {
      expect(await runner.run(event, makeStep())).toEqual(first)
      expect(linkedinDrafts).toEqual(["Approved draft"])
      expect(mockCreateGenerator).toHaveBeenCalledTimes(1)
      expect(telegramTexts).toHaveLength(messages)
      expect(patches).toHaveLength(patchCount)
      expect(patchedStatuses(patches)).not.toContain("awaiting-feedback-expired")
    } finally {
      clock.mockRestore()
    }
  })

  it("rejects LinkedIn approval when the profile destination changes after review", async () => {
    testRun()
    mockCreateGenerator.mockResolvedValueOnce({ text: "Reviewed draft", usage: { inputTokens: 5, outputTokens: 3 } })
    const { fetchMock, linkedinDrafts, patches, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    const env = mockEnv()
    waitForEvent.mockImplementationOnce(async () => {
      await env.APP_DB?.prepare(
        "UPDATE user_profile SET destinations_json = ?, revision = revision + 1 WHERE singleton_key = 'primary'",
      )
        .bind(JSON.stringify({ version: 1, linkedin: { authorUrn: "urn:li:person:replacement" } }))
        .run()
      return { type: "event", payload: { text: "__approve__", userId: 42 } }
    })
    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: { ...env, LINKEDIN_ACCESS_TOKEN: "valid-token" } })

    const outcome = await (
      wf as unknown as { run: (event: unknown, step: unknown) => Promise<{ outcome: string }> }
    ).run(makeEvent(), makeStep())

    expect(outcome).toEqual({ outcome: "not-configured" })
    expect(linkedinDrafts).toEqual([])
    expect(patchedStatuses(patches)).not.toContain("finalized")
    expect(telegramTexts.some((text) => text.includes("destination or owner changed"))).toBe(true)
  })

  it("does not mark approval expired when waiting fails for an unexpected reason", async () => {
    testRun()
    mockCreateGenerator.mockResolvedValueOnce({ text: "Draft", usage: { inputTokens: 5, outputTokens: 3 } })
    const { fetchMock, patches, linkedinDrafts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    const failure = new Error("workflow storage unavailable")
    waitForEvent.mockRejectedValueOnce(failure)
    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })
    await expect(
      (wf as unknown as { run: (e: unknown, s: unknown) => Promise<unknown> }).run(makeEvent(), makeStep()),
    ).rejects.toBe(failure)
    expect(patchedStatuses(patches)).not.toContain("awaiting-feedback-expired")
    expect(linkedinDrafts).toHaveLength(0)
  })

  it("times out when no feedback received, marking idea as expired", async () => {
    const responses = [{ text: "My draft content", usage: { inputTokens: 5, outputTokens: 3 } }]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, patches } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent.mockRejectedValue(workflowTimeoutError())

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(stepDo).toHaveBeenCalledWith("generate", expect.any(Function))
    expect(stepDo).toHaveBeenCalledWith("timeout-0", expect.any(Function))
    expect(stepDo).not.toHaveBeenCalledWith("notify-published", expect.any(Function))
    expect(stepDo).not.toHaveBeenCalledWith("archive", expect.any(Function))
    expect(stepDo).not.toHaveBeenCalledWith(expect.stringContaining("linkedin-publish"), expect.any(Function))
    expect(patchedStatuses(patches)).toContain("awaiting-feedback-expired")
  })

  it("publishes only the clean post while Telegram review shows the conversational response", async () => {
    const conversationResponse =
      'Here is the post around your chosen hook.\n\nOPENING HOOK (chosen)\n"quote"\n\nIMAGE IDEAS\n1. train shot\n\nTHE POST\nMy post body.'
    const cleanPost = "My post body."

    testRun()
    mockCreateGenerator.mockResolvedValue({
      toolCalls: [
        {
          id: "split",
          name: "submit_linkedin_response",
          input: { response: conversationResponse, post: cleanPost },
        },
      ],
      usage: { inputTokens: 5, outputTokens: 3 },
    })
    const { fetchMock, telegramTexts, linkedinDrafts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent.mockResolvedValue({ type: "event", payload: { text: "__approve__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
        LINKEDIN_ACCESS_TOKEN: "valid-token",
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        DEPLOYMENT_ENV: "development",
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(linkedinDrafts).toEqual([cleanPost])
    const draftMsg = telegramTexts.find((t) => t.startsWith("Draft for idea"))
    expect(draftMsg).toBeDefined()
    expect(draftMsg).toContain(conversationResponse)
    expect(draftMsg).toContain("Will be posted as a LinkedIn draft:")
    expect(draftMsg).toContain(cleanPost)
  })

  it("splits an at-cap response and near-cap post that together exceed one message", async () => {
    const maxResponse = "x".repeat(1500)
    const nearMaxPost = "p".repeat(2900)

    testRun()
    mockCreateGenerator.mockResolvedValue({
      toolCalls: [
        {
          id: "big",
          name: "submit_linkedin_response",
          input: { response: maxResponse, post: nearMaxPost },
        },
      ],
      usage: { inputTokens: 5, outputTokens: 3 },
    })
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent.mockResolvedValue({ type: "event", payload: { text: "__approve__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    const headerMsg = telegramTexts.find((t) => t.startsWith("Draft for idea"))
    expect(headerMsg).toBe(telegramTexts[0])
    const review = telegramTexts.slice(0, 2).join("")
    expect(review).toContain(maxResponse)
    expect(review).toContain(`Will be posted as a LinkedIn draft:\n\n${nearMaxPost}`)
    expect(review).toContain("Reply with feedback or tap below.")
    for (const text of telegramTexts) expect(text.length).toBeLessThanOrEqual(4096)
  })

  it("publishes the revised post on second approval, never the conversational response", async () => {
    const firstPost = "First post body."
    const revisedPost = "Revised post body."

    testRun()
    mockCreateGenerator.mockResolvedValueOnce({
      toolCalls: [
        {
          id: "first",
          name: "submit_linkedin_response",
          input: { response: "First conversational response", post: firstPost },
        },
      ],
      usage: { inputTokens: 5, outputTokens: 3 },
    })
    mockCreateGenerator.mockResolvedValueOnce({
      toolCalls: [
        {
          id: "revised",
          name: "submit_linkedin_response",
          input: { response: "Revised conversational response", post: revisedPost },
        },
      ],
      usage: { inputTokens: 5, outputTokens: 3 },
    })
    const { fetchMock, telegramTexts, linkedinDrafts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "Make it shorter" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
        LINKEDIN_ACCESS_TOKEN: "valid-token",
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        DEPLOYMENT_ENV: "development",
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(linkedinDrafts).toEqual([revisedPost])
    expect(linkedinDrafts[0]).not.toContain("Revised conversational response")
    const revisedMsg = telegramTexts.find((t) => t.startsWith("Revised draft for idea"))
    expect(revisedMsg).toBeDefined()
    expect(revisedMsg).toContain("Revised conversational response")
  })

  it("asks to reconnect and never leaks the LinkedIn token when publish returns 401", async () => {
    const responses = [{ text: "My draft content", usage: { inputTokens: 5, outputTokens: 3 } }]
    let callIdx = 0
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE], {
      linkedinStatus: 401,
      linkedinBody: JSON.stringify({ error: "invalid_token", access_token: "leaked-secret-abc" }),
    })
    vi.stubGlobal("fetch", fetchMock)

    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__linkedin-cancel__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
        LINKEDIN_ACCESS_TOKEN: "valid-token",
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        DEPLOYMENT_ENV: "development",
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    consoleSpy.mockRestore()

    expect(stepDo).toHaveBeenCalledWith("linkedin-publish-0-0", expect.any(Function))
    expect(stepDo).not.toHaveBeenCalledWith("notify-publish-failed", expect.any(Function))
    const reconnectMsg = telegramTexts.find((t) => t.startsWith("LinkedIn authorization is missing or expired."))
    expect(reconnectMsg).toBeDefined()
    expect(reconnectMsg).not.toContain("leaked-secret-abc")
    expect(reconnectMsg).not.toContain("valid-token")
    expect(reconnectMsg).toContain("/setup/linkedin")

    const allErrorOutput = consoleSpy.mock.calls.map((c) => c.join(" ")).join("\n")
    expect(allErrorOutput).not.toContain("leaked-secret-abc")
    expect(allErrorOutput).not.toContain("valid-token")
  })

  it("reports a token vault failure safely when approving", async () => {
    const responses = [{ text: "My draft content", usage: { inputTokens: 5, outputTokens: 3 } }]
    let callIdx = 0
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent.mockResolvedValue({ type: "event", payload: { text: "__approve__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        TOKEN_VAULT: {
          idFromName: () => "mock-do-id",
          get: () => ({ fetch: () => Promise.resolve(new Response("unavailable", { status: 500 })) }),
        } as never,
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    consoleSpy.mockRestore()

    expect(stepDo).toHaveBeenCalledWith(expect.stringContaining("linkedin-publish"), expect.any(Function))
    expect(stepDo).toHaveBeenCalledWith("notify-publish-failed", expect.any(Function))
    expect(telegramTexts[telegramTexts.length - 1]).toBe("❌ LinkedIn publish failed. Please try approving again.")
  })

  it("revises on feedback and asks to reconnect on a later approval without LinkedIn", async () => {
    const responses = [
      { text: "First draft", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "Revised draft", usage: { inputTokens: 5, outputTokens: 3 } },
    ]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "Make it shorter" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__linkedin-cancel__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(stepDo).toHaveBeenCalledWith(expect.stringContaining("revise-"), expect.any(Function))
    expect(stepDo).toHaveBeenCalledWith("linkedin-publish-1-0", expect.any(Function))
    expect(stepDo).toHaveBeenCalledWith("notify-publish-cancelled-1", expect.any(Function))
  })

  it("revision generator receives style, initial request, earlier drafts, and Telegram feedback in order", async () => {
    const responses = [
      { text: "First draft", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "Revised with feedback", usage: { inputTokens: 5, outputTokens: 3 } },
    ]
    let callIdx = 0
    const genCalls: { messages: { role: string; content: string }[] }[] = []

    testRun()
    mockCreateGenerator.mockImplementation(async (opts) => {
      genCalls.push(opts as { messages: { role: string; content: string }[] })
      return responses[callIdx++]
    })
    const { fetchMock } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "Make it more academic" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__linkedin-cancel__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    const reviseMessages = genCalls[1].messages
    expect(reviseMessages[0]).toEqual({
      role: "system",
      content: expect.stringContaining(`Style instructions:\n${STYLE_PROMPT}`),
    })
    expect(reviseMessages[1].role).toBe("user")
    expect(reviseMessages[1].content).toContain("Test idea")
    expect(reviseMessages[1].content).toContain("Body content")
    const draftMsgs = reviseMessages.filter((m) => m.role === "assistant")
    expect(draftMsgs[0].content).toBe("First draft")
    const feedbackMsgs = reviseMessages.filter((m) => m.role === "user" && m.content === "Make it more academic")
    expect(feedbackMsgs).toHaveLength(1)
    const feedbackIdx = reviseMessages.findIndex((m) => m.content === "Make it more academic")
    expect(reviseMessages[feedbackIdx - 1].role).toBe("assistant")
  })

  it("second revision also receives the first feedback and first revised draft", async () => {
    const responses = [
      { text: "Initial draft", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "Revised one", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "Revised two", usage: { inputTokens: 5, outputTokens: 3 } },
    ]
    let callIdx = 0
    const genCalls: { messages: { role: string; content: string }[] }[] = []

    testRun()
    mockCreateGenerator.mockImplementation(async (opts) => {
      genCalls.push(opts as { messages: { role: string; content: string }[] })
      return responses[callIdx++]
    })
    const { fetchMock } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "first feedback" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "second feedback" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__linkedin-cancel__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    const secondReviseMessages = genCalls[2].messages
    expect(secondReviseMessages.some((m) => m.role === "user" && m.content === "first feedback")).toBe(true)
    expect(secondReviseMessages.some((m) => m.role === "assistant" && m.content === "Revised one")).toBe(true)
    expect(secondReviseMessages.some((m) => m.role === "user" && m.content === "second feedback")).toBe(true)
  })

  it("Revise More (__revise__) adds no synthetic transcript message; the next real reply changes history", async () => {
    const responses = [
      { text: "Initial draft", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "Revised after real reply", usage: { inputTokens: 5, outputTokens: 3 } },
    ]
    let callIdx = 0
    const genCalls: { messages: { role: string; content: string }[] }[] = []

    testRun()
    mockCreateGenerator.mockImplementation(async (opts) => {
      genCalls.push(opts as { messages: { role: string; content: string }[] })
      return responses[callIdx++]
    })
    const { fetchMock } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "__revise__" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "actually make it shorter" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__linkedin-cancel__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(genCalls).toHaveLength(2)
    const firstReviseMessages = genCalls[1].messages
    expect(firstReviseMessages.some((m) => m.content === "__revise__")).toBe(false)
    const lastAssistantBeforeInstruction = [...firstReviseMessages].reverse().find((m) => m.role === "assistant")
    expect(lastAssistantBeforeInstruction?.content).toBe("Initial draft")
    expect(firstReviseMessages.some((m) => m.role === "user" && m.content === "actually make it shorter")).toBe(true)
  })

  it("counts a Revise More click and its reply as one revision and keeps the final draft approvable", async () => {
    const responses = [
      { text: "draft-0", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "draft-1", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "draft-2", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "draft-3", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "draft-4", usage: { inputTokens: 5, outputTokens: 3 } },
    ]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, linkedinDrafts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    // Four button-driven revisions, each a __revise__ click plus one real reply.
    for (let n = 0; n < 4; n++) {
      waitForEvent
        .mockResolvedValueOnce({ type: "event", payload: { text: "__revise__" } })
        .mockResolvedValueOnce({ type: "event", payload: { text: `feedback-${n}` } })
    }
    waitForEvent.mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
        LINKEDIN_ACCESS_TOKEN: "valid-token",
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        DEPLOYMENT_ENV: "development",
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(stepDo).toHaveBeenCalledWith("revise-3", expect.any(Function))
    expect(stepDo).not.toHaveBeenCalledWith("revise-4", expect.any(Function))
    expect(stepDo).toHaveBeenCalledWith("linkedin-publish-8-0", expect.any(Function))
    expect(linkedinDrafts).toEqual(["draft-4"])
  })

  it("declines feedback past the revision limit but still publishes on the final draft approval", async () => {
    const responses = [
      { text: "draft-0", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "draft-1", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "draft-2", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "draft-3", usage: { inputTokens: 5, outputTokens: 3 } },
      { text: "draft-4", usage: { inputTokens: 5, outputTokens: 3 } },
    ]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, telegramTexts, linkedinDrafts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "feedback-0" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "feedback-1" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "feedback-2" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "feedback-3" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "feedback-4" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
        LINKEDIN_ACCESS_TOKEN: "valid-token",
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        DEPLOYMENT_ENV: "development",
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(stepDo).toHaveBeenCalledWith("notify-revision-limit-4", expect.any(Function))
    expect(stepDo).not.toHaveBeenCalledWith("revise-4", expect.any(Function))
    expect(telegramTexts.some((t) => t.includes("Revision limit reached"))).toBe(true)
    expect(linkedinDrafts).toEqual(["draft-4"])
  })

  it("throws TranscriptTooLargeError before any Notion update when the generate transcript is oversized", async () => {
    testRun()
    mockCreateGenerator.mockResolvedValueOnce({
      text: "big draft",
      usage: { inputTokens: 5, outputTokens: 3 },
    })
    mockAssertStepOutputSize.mockImplementation(() => {
      throw new TranscriptTooLargeError("too big", 950 * 1024, 900 * 1024)
    })
    const { fetchMock, patches } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await expect(
      (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep()),
    ).rejects.toThrow("too big")
    expect(patches).toHaveLength(0)
  })

  it("includes cost line in initial Telegram notification", async () => {
    const responses = [
      { text: "My draft content", usage: { inputTokens: 100000, outputTokens: 50000, reportedCostUsd: 0.1234 } },
    ]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent.mockResolvedValue({ type: "event", payload: { text: "__approve__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    const notifyMsg = telegramTexts.find((t) => t.startsWith("Draft for idea"))
    expect(notifyMsg).toBeDefined()
    expect(notifyMsg).toContain("Cost: $")
    expect(notifyMsg).toContain("100000 in")
    expect(notifyMsg).toContain("50000 out")
    expect(notifyMsg).toContain("google/gemini-2.5-flash")
    expect(notifyMsg).toContain("$0.1234")
    expect(mockProviderSelection).toHaveBeenCalledWith(
      "openrouter-key",
      "openrouter",
      "google/gemini-2.5-flash",
      expect.any(Number),
    )
  })

  it("cumulative cost across revisions appears in revised notification", async () => {
    const responses = [
      { text: "First draft", usage: { inputTokens: 100, outputTokens: 50, reportedCostUsd: 0.001 } },
      { text: "Revised draft", usage: { inputTokens: 200, outputTokens: 80, reportedCostUsd: 0.002 } },
    ]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "Make it punchier" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__linkedin-cancel__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    const notifyMsg = telegramTexts.find((t) => t.startsWith("Revised draft for idea"))
    expect(notifyMsg).toBeDefined()
    expect(notifyMsg).toContain("Cost: $")
    expect(notifyMsg).toContain("$0.0030")
    expect(mockProviderSelection).toHaveBeenCalledTimes(2)
    expect(notifyMsg).toContain("300 in")
    expect(notifyMsg).toContain("130 out")
    expect(notifyMsg).toContain("$0.0030")
    expect(mockProviderSelection).toHaveBeenCalledTimes(2)
  })

  it("uses the verified profile owner chat when an idea has no originating chat", async () => {
    const responses = [{ text: "Draft", usage: { inputTokens: 100, outputTokens: 50, reportedCostUsd: 0.001 } }]
    let callIdx = 0
    const noChatPage = { ...BASE_PAGE, chatId: undefined }

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    waitForEvent.mockRejectedValue(workflowTimeoutError())
    const { fetchMock, patches, telegramTexts } = buildFetch([noChatPage])
    vi.stubGlobal("fetch", fetchMock)

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    expect(telegramTexts.length).toBeGreaterThan(0)
    expect(patchedStatuses(patches)).toContain("awaiting-feedback-expired")
  })

  it("includes cost line in publish notification when one token dimension is zero", async () => {
    const responses = [{ text: "Draft content", usage: { inputTokens: 0, outputTokens: 50, reportedCostUsd: 0.003 } }]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent.mockResolvedValue({ type: "event", payload: { text: "__approve__" } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
        LINKEDIN_ACCESS_TOKEN: "valid-token",
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        DEPLOYMENT_ENV: "development",
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    const publishMsg = telegramTexts.find((t) => t.startsWith("✅"))
    expect(publishMsg).toBeDefined()
    expect(publishMsg).toContain("Cost: $")
    expect(publishMsg).toContain("0 in")
    expect(publishMsg).toContain("50 out")
    expect(publishMsg).toContain("google/gemini-2.5-flash")
  })

  it("restores cumulative cost and latest cost line when a completed revision step is replayed", async () => {
    const responses = [{ text: "First draft", usage: { inputTokens: 100, outputTokens: 50, reportedCostUsd: 0.001 } }]
    let callIdx = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    waitForEvent
      .mockResolvedValueOnce({ type: "event", payload: { text: "Make it shorter" } })
      .mockResolvedValueOnce({ type: "event", payload: { text: "__approve__" } })

    stepDo.mockImplementation(async (name: string, fn: () => unknown) => {
      if (name === "revise-0") {
        return {
          draft: "Revised draft",
          post: "Revised post",
          messages: [],
          costInputTokens: 300,
          costOutputTokens: 130,
          costLine: "\n\n_Est. cost: ~$0.0000 (300 in / 130 out, deepseek-flash)_",
          model: "deepseek-flash",
        }
      }
      return fn()
    })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...mockEnv(),
        ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
        LINKEDIN_ACCESS_TOKEN: "valid-token",
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        DEPLOYMENT_ENV: "development",
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep())

    const publishMsg = telegramTexts.find((t) => t.startsWith("✅"))
    expect(publishMsg).toBeDefined()
    expect(publishMsg).toContain("300 in")
    expect(publishMsg).toContain("130 out")
  })

  it("does not resend a draft when interaction registration is retried", async () => {
    const completedSteps = new Map<string, unknown>()
    const sendStep = vi.fn(async (name: string, fn: () => Promise<unknown>) => {
      if (completedSteps.has(name)) return completedSteps.get(name)
      const result = await fn()
      completedSteps.set(name, result)
      return result
    })
    const retryingStep = {
      do: sendStep,
      waitForEvent: vi.fn().mockRejectedValue(workflowTimeoutError()),
      sleep: vi.fn(),
      sleepUntil: vi.fn(),
    }
    const responses = [{ text: "Draft content", usage: { inputTokens: 5, outputTokens: 3 } }]
    let callIndex = 0
    let registrationAttempts = 0

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIndex++])
    const { fetchMock, telegramTexts } = buildFetch([BASE_PAGE])
    vi.stubGlobal("fetch", fetchMock)
    const router = {
      idFromName: () => "router-id",
      get: () => ({
        fetch: async () => {
          registrationAttempts++
          return registrationAttempts === 1 ? new Response("failure", { status: 500 }) : Response.json({ ok: true })
        },
      }),
    }
    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: { ...mockEnv(), INTERACTION_ROUTER: router as never } })

    await expect(
      (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), retryingStep),
    ).rejects.toThrow("Interaction router /register failed")
    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), retryingStep)

    expect(telegramTexts.filter((t) => t.startsWith("Draft")).length).toBe(1)
    expect(sendStep).toHaveBeenCalledWith("register-notify-interactions", expect.any(Function))
  })

  it("notifies the operator with safe wording and rethrows when the generate step hits a Notion 401", async () => {
    const responses = [{ text: "My draft content", usage: { inputTokens: 5, outputTokens: 3 } }]
    let callIdx = 0
    const telegramBodies: { chat_id?: string | number; text?: string }[] = []
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string, opts?: RequestInit) => {
        if (url?.includes?.("api.telegram.org")) {
          const body = JSON.parse(opts?.body as string) as { chat_id?: string | number; text?: string }
          telegramBodies.push(body)
          return { ok: true, json: () => Promise.resolve({ ok: true, result: { message_id: 100 } }) }
        }
        if (url.includes("api.notion.com"))
          return { ok: false, status: 401, text: () => Promise.resolve('{"message":"Bad credentials"}') }
        const path = url.split("/contents/")[1]
        const content = path === "style-prompt.md" ? STYLE_PROMPT : ""
        return { ok: true, json: () => Promise.resolve({ content: b64(content), sha: "s1" }) }
      }),
    )

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    await expect(
      (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(makeEvent(), makeStep()),
    ).rejects.toThrow("401")
    consoleSpy.mockRestore()

    expect(telegramBodies).toHaveLength(1)
    expect(telegramBodies[0].chat_id).toBe("42")
    expect(telegramBodies[0].text).toContain("Storage access was denied (HTTP 401)")
    expect(telegramBodies[0].text).not.toContain("Bad credentials")
  })

  it("prefers the payload chatId over the operator fallback when notifying", async () => {
    const responses = [{ text: "My draft content", usage: { inputTokens: 5, outputTokens: 3 } }]
    let callIdx = 0
    let notifiedChatId = ""
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    testRun()
    mockCreateGenerator.mockImplementation(async () => responses[callIdx++])
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string, opts?: RequestInit) => {
        if (url?.includes?.("api.telegram.org")) {
          const body = JSON.parse(opts?.body as string) as { chat_id?: string | number }
          notifiedChatId = String(body.chat_id)
          return { ok: true, json: () => Promise.resolve({ ok: true, result: { message_id: 100 } }) }
        }
        if (url.includes("api.notion.com")) return { ok: false, status: 401, text: () => Promise.resolve("denied") }
        const path = url.split("/contents/")[1]
        const content = path === "style-prompt.md" ? STYLE_PROMPT : ""
        return { ok: true, json: () => Promise.resolve({ content: b64(content), sha: "s1" }) }
      }),
    )

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, { env: mockEnv() })

    const event = makeEvent() as { payload: { chatId?: string } }
    event.payload.chatId = "777"
    await expect(
      (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(event, makeStep()),
    ).rejects.toThrow("401")
    consoleSpy.mockRestore()

    expect(notifiedChatId).toBe("777")
  })
})
