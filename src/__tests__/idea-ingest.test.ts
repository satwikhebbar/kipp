import { afterEach, describe, expect, it, vi } from "vitest"
import { claimInstanceId, IdeaIngestDO, WORKFLOW_REPAIR_COOLDOWN_MS } from "../core/idea-ingest"
import { createTestAppDb } from "./d1-test-db"

const NOTION_DS = "ds-1"

interface FakeWorkflowInstance {
  status: string
  restartCount: number
}

function fakeNotionPages() {
  const pages = new Map<
    string,
    { page: Record<string, unknown>; markdown: string; kippId: number; dataSourceId: string; idempotencyKey?: string }
  >()
  const writes: string[] = []
  let nextKippId = 1

  const fetchStub = vi.fn(async (url: RequestInfo | URL, opts?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url
    const querySource = urlStr.match(/^https:\/\/api\.notion\.com\/v1\/data_sources\/([^/]+)\/query$/)?.[1]
    if (querySource) {
      const body = JSON.parse(opts?.body as string) as {
        filter?: { property: string; rich_text?: { equals?: string } }
      }
      const key = body.filter?.property === "Idempotency Key" ? body.filter.rich_text?.equals : undefined
      const results = key
        ? [...pages.values()]
            .filter((p) => p.dataSourceId === querySource && p.idempotencyKey === key)
            .map((p) => p.page)
        : [...pages.values()].filter((p) => p.dataSourceId === querySource).map((p) => p.page)
      return respond({ object: "list", results, has_more: false, next_cursor: null })
    }
    if (urlStr === "https://api.notion.com/v1/pages" && opts?.method === "POST") {
      const body = JSON.parse(opts.body as string) as {
        properties: {
          "Idempotency Key"?: { rich_text?: Array<{ text: { content: string } }> }
          Title?: { title?: Array<{ text: { content: string } }> }
          Status?: { status?: { name: string } }
        }
        markdown: string
        parent: { data_source_id: string }
      }
      writes.push(body.parent.data_source_id)
      const id = `page_${pages.size + 1}`
      pages.set(id, {
        kippId: nextKippId,
        dataSourceId: body.parent.data_source_id,
        idempotencyKey: body.properties["Idempotency Key"]?.rich_text?.[0]?.text?.content,
        markdown: body.markdown,
        page: {
          object: "page",
          id,
          created_time: "2026-08-01T00:00:00.000Z",
          properties: {
            "Kipp ID": { type: "unique_id", unique_id: { prefix: null, number: nextKippId++ } },
            ...body.properties,
          },
        },
      })
      return respond(pages.get(id)?.page)
    }
    const markdownMatch = urlStr.match(/\/v1\/pages\/([^/]+)\/markdown$/)
    if (markdownMatch) {
      const stored = pages.get(markdownMatch[1])
      if (!stored) return respond({ message: "object_not_found" }, 404)
      if (opts?.method === "PATCH") {
        stored.markdown = (
          JSON.parse(opts.body as string) as { replace_content: { new_str: string } }
        ).replace_content.new_str
      }
      return respond({
        object: "page_markdown",
        id: markdownMatch[1],
        markdown: stored.markdown,
        truncated: false,
        unknown_block_ids: [],
      })
    }
    const pageMatch = urlStr.match(/\/v1\/pages\/([^/]+)$/)
    if (pageMatch) {
      const stored = pages.get(pageMatch[1])
      if (!stored) return respond({ message: "object_not_found" }, 404)
      return respond(stored.page)
    }
    throw new Error(`Unexpected notion fetch: ${opts?.method ?? "GET"} ${urlStr}`)
  })

  return { fetchStub, pages, writes }
}

function respond(body: unknown, status = 200) {
  const ok = status >= 200 && status < 300
  return {
    ok,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
    headers: new Map(),
  }
}

function makeHarness() {
  const storage = new Map<string, Map<string, unknown>>()
  const workflows = new Map<string, FakeWorkflowInstance>()
  const notion = fakeNotionPages()
  let changeSourceAfterProfileRead: string | null = null
  const appDb = createTestAppDb({
    afterProfileRead(db) {
      if (!changeSourceAfterProfileRead) return
      const sourceId = changeSourceAfterProfileRead
      changeSourceAfterProfileRead = null
      const row = db.prepare("SELECT sources_json FROM user_profile WHERE singleton_key = 'primary'").get() as {
        sources_json: string
      }
      const sources = JSON.parse(row.sources_json) as { notion: { ideasDataSourceId: string } }
      sources.notion.ideasDataSourceId = sourceId
      db.prepare("UPDATE user_profile SET sources_json = ? WHERE singleton_key = 'primary'").run(
        JSON.stringify(sources),
      )
    },
  })

  const doStorage = (name: string) => {
    let store = storage.get(name)
    if (!store) {
      store = new Map()
      storage.set(name, store)
    }
    return store
  }

  function doFetch(name: string, url: string, init?: RequestInit): Promise<Response> {
    const ctx = {
      storage: {
        get: async (key: string) => doStorage(name).get(key),
        put: async (key: string, value: unknown) => {
          doStorage(name).set(key, value)
        },
      },
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    }
    const env = {
      NOTION_API_KEY: "secret",
      TELEGRAM_BOT_TOKEN: "123:token",
      TELEGRAM_ALLOWED_USER_ID: "42",
      APP_DB: appDb,
      NOTION_FREE_TIER: "false",
      IDEA_INGEST: {
        idFromName: (n: string) => ({ name: n }),
        get: (id: { name: string }) => ({ fetch: (u: string, o?: RequestInit) => doFetch(id.name, u, o) }),
      },
      PIPELINE_WORKFLOW: {
        createBatch: async (batch: Array<{ id?: string; params?: unknown }>) => {
          const created: Array<{ id: string }> = []
          for (const item of batch) {
            const id = item.id as string
            if (workflows.has(id)) continue
            workflows.set(id, { status: "queued", restartCount: 0 })
            created.push({ id })
          }
          return created
        },
        get: async (instanceId: string) => ({
          status: async () => ({ status: workflows.get(instanceId)?.status ?? "unknown" }),
          restart: async () => {
            const instance = workflows.get(instanceId)
            if (instance) {
              instance.restartCount++
              instance.status = "queued"
            }
          },
        }),
      },
    }
    return new IdeaIngestDO(ctx as never, env as never).fetch(new Request(url, { ...init }))
  }

  function ingestRaw(key: string, payload: Record<string, unknown>) {
    return doFetch(`ingest:${NOTION_DS}:${key}`, "http://ingest/ingest", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  }

  function ingest(key: string, body: string, startWorkflow?: boolean) {
    return ingestRaw(key, {
      key,
      sourceDataSourceId: NOTION_DS,
      idea: { status: "raw", source: "telegram", body, chatId: "100" },
      startWorkflow,
    })
  }

  function startRaw(pageId: string, body: Record<string, unknown>) {
    return doFetch(`claim:${pageId}`, "http://ingest/start", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  function start(
    pageId: string,
    ideaId: string,
    identity: unknown = {
      profileId: "profile-test",
      telegramBotId: "123",
      ownerTelegramId: "42",
    },
  ) {
    return startRaw(pageId, { pageId, ideaId, source: "telegram", identity })
  }

  async function setDataSource(sourceId: string) {
    const row = await appDb
      .prepare("SELECT sources_json FROM user_profile WHERE singleton_key = 'primary'")
      .bind()
      .first<{ sources_json: string }>()
    const sources = JSON.parse(row?.sources_json ?? "{}") as { notion: { ideasDataSourceId: string } }
    sources.notion.ideasDataSourceId = sourceId
    await appDb
      .prepare("UPDATE user_profile SET sources_json = ? WHERE singleton_key = 'primary'")
      .bind(JSON.stringify(sources))
      .run()
  }

  return {
    storage,
    workflows,
    notion,
    ingest,
    ingestRaw,
    start,
    startRaw,
    setDataSource,
    changeSourceAfterNextProfileRead(sourceId: string) {
      changeSourceAfterProfileRead = sourceId
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("IdeaIngestDO", () => {
  it("rejects absent or empty reserved Notion source IDs before contacting Notion", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    const base = { idea: { status: "raw", source: "telegram", body: "Unbound idea", chatId: "100" } }

    const absent = await harness.ingestRaw("missing-source", { ...base, key: "missing-source" })
    const empty = await harness.ingestRaw("empty-source", {
      ...base,
      key: "empty-source",
      sourceDataSourceId: "",
    })

    expect(absent.status).toBe(400)
    expect(empty.status).toBe(400)
    expect(harness.notion.fetchStub).not.toHaveBeenCalled()
    expect(harness.notion.writes).toEqual([])
  })

  it("rejects missing and partial workflow identity, and accepts only a complete matching binding", async () => {
    const harness = makeHarness()

    expect((await harness.startRaw("page-no-identity", { pageId: "page-no-identity", ideaId: "1" })).status).toBe(400)
    expect((await harness.start("page-empty-identity", "1", {})).status).toBe(400)
    expect((await harness.start("page-partial-identity", "1", { profileId: "profile-test" })).status).toBe(400)
    expect(
      (
        await harness.start("page-mismatched-identity", "1", {
          profileId: "other-profile",
          telegramBotId: "123",
          ownerTelegramId: "42",
        })
      ).status,
    ).toBe(403)
    expect(harness.workflows.size).toBe(0)

    const valid = await harness.start("page-valid-identity", "1")
    expect(valid.status).toBe(200)
    expect(harness.workflows.size).toBe(1)
  })

  it("rejects a source change between profile reads and retries against the original source without stale reuse", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    harness.changeSourceAfterNextProfileRead("ds-2")

    const raced = await harness.ingest("tg:source-race", "Source-bound idea")
    expect(raced.status).toBe(409)
    expect(harness.notion.fetchStub).not.toHaveBeenCalled()
    expect(harness.notion.writes).toEqual([])

    await harness.setDataSource(NOTION_DS)
    const retry = await harness.ingest("tg:source-race", "Source-bound idea")
    expect(retry.status).toBe(200)
    const retryBody = (await retry.json()) as { pageId: string }
    expect(harness.notion.writes).toEqual([NOTION_DS])

    const duplicate = await harness.ingest("tg:source-race", "Source-bound idea duplicate")
    expect(duplicate.status).toBe(200)
    await expect(duplicate.json()).resolves.toMatchObject({ pageId: retryBody.pageId })
    expect(harness.notion.writes).toEqual([NOTION_DS])
  })

  it("ingest creates one page and one workflow instance for a duplicate key", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    const first = await harness.ingest("tg:1:1", "Idea one", true)
    const firstBody = (await first.json()) as { pageId: string; ideaId: string; workflowInstanceId: string }
    const second = await harness.ingest("tg:1:1", "Idea one duplicate", true)
    const secondBody = (await second.json()) as { pageId: string; ideaId: string; workflowInstanceId: string }

    expect(firstBody.pageId).toBe(secondBody.pageId)
    expect(firstBody.ideaId).toBe(secondBody.ideaId)
    expect(harness.notion.pages.size).toBe(1)
    expect(firstBody.workflowInstanceId).toBe(secondBody.workflowInstanceId)
  })

  it("ingests identical body text under distinct keys as two separate pages", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    const first = await harness.ingest("tg:5:1", "Identical idea text", true)
    const second = await harness.ingest("tg:5:2", "Identical idea text", true)
    const firstBody = (await first.json()) as { pageId: string; ideaId: string; workflowInstanceId: string }
    const secondBody = (await second.json()) as { pageId: string; ideaId: string; workflowInstanceId: string }

    expect(harness.notion.pages.size).toBe(2)
    expect(firstBody.pageId).not.toBe(secondBody.pageId)
    expect(firstBody.ideaId).not.toBe(secondBody.ideaId)
    expect(firstBody.workflowInstanceId).not.toBe(secondBody.workflowInstanceId)
  })

  it("ingest without startWorkflow does not start a workflow", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    const res = await harness.ingest("tg:2:2", "Idea two", false)
    const body = (await res.json()) as { workflowInstanceId?: string; ideaId: string }
    expect(body.workflowInstanceId).toBeUndefined()
    expect(body.ideaId).toBe("1")
    expect(harness.workflows.size).toBe(0)
  })

  it("adopts an existing page when the key is already present in Notion", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    await harness.ingest("tg:3:3", "First", false)
    harness.storage.clear()
    const res = await harness.ingest("tg:3:3", "Retry after lost record", false)
    const body = (await res.json()) as { pageId: string; ideaId: string }
    expect(harness.notion.pages.size).toBe(1)
    expect(body.ideaId).toBe("1")
    expect(harness.notion.pages.get(body.pageId)?.markdown).toBe("First")
  })

  it("crash before createBatch persists: retry yields exactly one instance", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    await harness.ingest("tg:4:4", "Idea four", true)
    // simulate a crash before the claim record persisted
    harness.storage.get("claim:page_1")?.clear()
    const res = await harness.start("page_1", "1")
    const body = (await res.json()) as { workflowInstanceId: string; alreadyStarted: boolean }
    expect(body.alreadyStarted).toBe(true)
    expect(harness.workflows.size).toBe(1)
  })

  it("crash after createBatch before started persisted: idempotent re-issue adopts the same instance", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    await harness.ingest("tg:5:5", "Idea five", true)
    const expectedId = await claimInstanceId("page_1")
    expect(harness.workflows.has(expectedId)).toBe(true)
    // simulate the crash window: the workflow batch was created but the claim
    // record never persisted, so a re-issue must adopt the existing instance
    harness.storage.get("claim:page_1")?.clear()
    const res = await harness.ingest("tg:5:5", "Idea five retry", true)
    const body = (await res.json()) as { workflowInstanceId: string; alreadyStarted: boolean }
    expect(body.workflowInstanceId).toBe(expectedId)
    expect(body.alreadyStarted).toBe(true)
    expect(harness.workflows.size).toBe(1)
  })

  it("repairs an errored instance on the started fast path, cooldown-bounded", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    await harness.ingest("tg:6:6", "Idea six", true)
    const expectedId = await claimInstanceId("page_1")
    const instance = harness.workflows.get(expectedId) as FakeWorkflowInstance
    instance.status = "errored"

    const first = await harness.start("page_1", "1")
    expect((await first.json()) as { alreadyStarted: boolean }).toEqual({
      workflowInstanceId: expectedId,
      alreadyStarted: true,
    })
    expect(instance.restartCount).toBe(1)

    instance.status = "errored"
    const second = await harness.start("page_1", "1")
    expect((await second.json()) as { alreadyStarted: boolean }).toEqual({
      workflowInstanceId: expectedId,
      alreadyStarted: true,
    })
    expect(instance.restartCount).toBe(1)
  })

  it("repairs again after the cooldown window has elapsed", async () => {
    vi.useFakeTimers()
    try {
      const harness = makeHarness()
      vi.stubGlobal("fetch", harness.notion.fetchStub)
      await harness.ingest("tg:7:7", "Idea seven", true)
      const expectedId = await claimInstanceId("page_1")
      const instance = harness.workflows.get(expectedId) as FakeWorkflowInstance
      instance.status = "errored"
      await harness.start("page_1", "1")
      expect(instance.restartCount).toBe(1)

      instance.status = "errored"
      vi.advanceTimersByTime(WORKFLOW_REPAIR_COOLDOWN_MS + 1)
      await harness.start("page_1", "1")
      expect(instance.restartCount).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("unified ownership: RSS-ingest delegation and cadence start derive the same instance id", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    await harness.ingest("tg:8:8", "Idea eight", true)
    const ingestInstance = (await harness.ingest("tg:8:8", "dup", true).then((r) => r.json())) as {
      workflowInstanceId: string
    }
    const cadenceStart = (await harness.start("page_1", "1").then((r) => r.json())) as { workflowInstanceId: string }
    expect(ingestInstance.workflowInstanceId).toBe(cadenceStart.workflowInstanceId)
    expect(harness.workflows.size).toBe(1)
  })

  it("a complete instance is never restarted", async () => {
    const harness = makeHarness()
    vi.stubGlobal("fetch", harness.notion.fetchStub)
    await harness.ingest("tg:9:9", "Idea nine", true)
    const expectedId = await claimInstanceId("page_1")
    const instance = harness.workflows.get(expectedId) as FakeWorkflowInstance
    instance.status = "complete"
    await harness.start("page_1", "1")
    expect(instance.restartCount).toBe(0)
  })
})
