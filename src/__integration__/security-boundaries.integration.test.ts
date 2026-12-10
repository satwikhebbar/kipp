import { afterEach, describe, expect, it, vi } from "vitest"
import { createTestAppDb } from "../__tests__/d1-test-db"
import type { Env } from "../core/types"
import { PipelineWorkflow } from "../linkedin/workflow"
import { handleTelegramWebhook } from "../triggers/telegram-webhook"
import { createFakeInteractionRouter, createFakeNetwork, type FakeNotionPage } from "./setup"

vi.mock("cloudflare:workers", () => {
  class WorkflowEntrypoint {
    env!: Env
    ctx!: unknown
  }
  return { WorkflowEntrypoint }
})

function baseEnv(overrides?: Partial<Env>): Env {
  return {
    GITHUB_PAT: "pat",
    DATA_REPO_OWNER: "o",
    DATA_REPO_NAME: "r",
    TELEGRAM_BOT_TOKEN: "123:token",
    TELEGRAM_WEBHOOK_SECRET: "my-secret",
    TELEGRAM_ALLOWED_USER_ID: "",
    LINKEDIN_CLIENT_ID: "",
    LINKEDIN_CLIENT_SECRET: "",
    LINKEDIN_ACCESS_TOKEN: "",
    LLM_API_KEY: "direct-key",
    OPENROUTER_API_KEY: "router-key",
    LLM_PROVIDER: "deepseek",
    POSTING_CADENCE_DAYS: "7",
    WAIT_FOR_FEEDBACK_HOURS: "168",
    NOTION_API_KEY: "secret",
    NOTION_FREE_TIER: "false",
    ALLOW_INSECURE_LOCAL_TOKEN_FALLBACK: "true",
    DEPLOYMENT_ENV: "development",
    TOKEN_VAULT: {
      idFromName: () => ({}) as never,
      get: () => ({ fetch: () => Promise.resolve(new Response(JSON.stringify({ tokens: null }), { status: 200 })) }),
    } as never,
    APP_DB: createTestAppDb({ authorUrn: "urn:li:person:123" }),
    INTERACTION_ROUTER: createFakeInteractionRouter().namespace,
    PIPELINE_WORKFLOW: {} as never,
    ...overrides,
  } as never
}

describe("security-boundaries", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("rejects requests with invalid webhook secret", async () => {
    vi.stubGlobal("fetch", createFakeNetwork().fetch)
    const env = baseEnv()
    const res = await handleTelegramWebhook(
      new Request("http://localhost", {
        headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
      }),
      env,
    )
    expect(res.status).toBe(401)
  })

  it("rejects messages from disallowed users", async () => {
    vi.stubGlobal("fetch", createFakeNetwork().fetch)
    const env = baseEnv({ TELEGRAM_ALLOWED_USER_ID: "42" })
    const body = JSON.stringify({
      update_id: 1,
      message: { message_id: 1, from: { id: 99, is_bot: false }, chat: { id: 99, type: "private" }, text: "/add test" },
    })
    const res = await handleTelegramWebhook(
      new Request("http://localhost", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "my-secret", "Content-Type": "application/json" },
        body,
      }),
      env,
    )
    expect(res.status).toBe(403)
  })

  it("rejects callback queries from disallowed users", async () => {
    vi.stubGlobal("fetch", createFakeNetwork().fetch)
    const env = baseEnv({ TELEGRAM_ALLOWED_USER_ID: "42" })
    const body = JSON.stringify({
      update_id: 1,
      callback_query: {
        id: "cq-1",
        from: { id: 99 },
        message: { message_id: 1, chat: { id: 100 } },
        data: "confirm:wf-1",
      },
    })
    const res = await handleTelegramWebhook(
      new Request("http://localhost", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "my-secret", "Content-Type": "application/json" },
        body,
      }),
      env,
    )
    expect(res.status).toBe(403)
  })

  it("rejects revise callback queries from disallowed users", async () => {
    vi.stubGlobal("fetch", createFakeNetwork().fetch)
    const env = baseEnv({ TELEGRAM_ALLOWED_USER_ID: "42" })
    const body = JSON.stringify({
      update_id: 1,
      callback_query: {
        id: "cq-2",
        from: { id: 99 },
        message: { message_id: 1, chat: { id: 100 } },
        data: "revise:wf-1",
      },
    })
    const res = await handleTelegramWebhook(
      new Request("http://localhost", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "my-secret", "Content-Type": "application/json" },
        body,
      }),
      env,
    )
    expect(res.status).toBe(403)
  })

  it("returns 404 for unseeded GitHub files in the fake harness", async () => {
    const { fetch } = createFakeNetwork()
    const res = await fetch("https://api.github.com/repos/o/r/contents/nonexistent.md")
    expect(res.status).toBe(404)
  })

  it("throws on unexpected external fetch", async () => {
    const { fetch } = createFakeNetwork()
    await expect(fetch("https://unexpected-api.example.com/data")).rejects.toThrow("Unexpected fetch")
  })

  it("does not leak LinkedIn token in Telegram error message on publish failure", async () => {
    const telegramTexts: string[] = []

    const stepDo = vi.fn(async (_name: string, fn: () => unknown) => fn())
    const waitForEvent = vi.fn()

    const RAW_PAGE: FakeNotionPage = {
      pageId: "page_1",
      kippId: 1,
      title: "Test idea",
      status: "raw",
      source: "manual",
      markdown: "Body content",
      chatId: "42",
    }

    const { fetch: harnessFetch } = createFakeNetwork({
      notionPages: [RAW_PAGE],
      llmResponses: [
        {
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "draft",
                    type: "function",
                    function: {
                      name: "submit_linkedin_response",
                      arguments: JSON.stringify({
                        response: "My complete response",
                        post: "My complete response",
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ],
    })

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: RequestInfo | URL, opts?: RequestInit) => {
        const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url
        if (urlStr.includes("api.linkedin.com")) {
          return {
            ok: false,
            status: 401,
            text: () => Promise.resolve(JSON.stringify({ error: "invalid_token", access_token: "leaked-secret-abc" })),
          }
        }
        if (urlStr.includes("api.telegram.org")) {
          const parsed = JSON.parse(opts?.body as string) as { text?: string; chat_id?: number }
          if (parsed.text) telegramTexts.push(parsed.text)
          return { ok: true, json: () => Promise.resolve({ ok: true, result: { message_id: 100 } }) }
        }
        return harnessFetch(url, opts)
      }),
    )

    waitForEvent.mockResolvedValue({ type: "event", payload: { text: "__approve__", userId: 42 } })

    const wf = new PipelineWorkflow({} as never, {} as never)
    Object.assign(wf, {
      env: {
        ...baseEnv({ TELEGRAM_ALLOWED_USER_ID: "42" }),
        LINKEDIN_ACCESS_TOKEN: "valid-token",
      },
    })

    await (wf as unknown as { run: (e: unknown, s: unknown) => Promise<void> }).run(
      {
        payload: {
          pageId: "page_1",
          ideaId: "1",
          source: "manual",
          identity: { profileId: "profile-test", telegramBotId: "123", ownerTelegramId: "42" },
        },
        instanceId: "wf-1",
        timestamp: new Date(),
        workflowName: "",
      },
      { do: stepDo, waitForEvent, sleep: vi.fn(), sleepUntil: vi.fn() },
    )

    const leakedMsg = telegramTexts.find((t) => t.includes("leaked-secret-abc"))
    expect(leakedMsg).toBeUndefined()
    const tokenMsg = telegramTexts.find((t) => t.includes("valid-token"))
    expect(tokenMsg).toBeUndefined()
    const reconnectMsg = telegramTexts.find((t) => t.includes("LinkedIn authorization is missing or expired."))
    expect(reconnectMsg).toBeDefined()
  })
})
