import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../core/types"
import { createD1TestDbFromDirectory } from "./d1-test-db"

const setupAccess = vi.hoisted(() => vi.fn())
vi.mock("../triggers/oauth", () => ({ hasSetupAccess: setupAccess }))

import { handleUserProfile } from "../triggers/user-profile"

function env(): Env {
  return {
    APP_DB: createD1TestDbFromDirectory("app-migrations").d1,
    TELEGRAM_BOT_TOKEN: "123:secret",
    TELEGRAM_ALLOWED_USER_ID: "42",
  } as unknown as Env
}

const profileInput = {
  telegramBotId: "123",
  telegramUserId: "42",
  destinations: { version: 1, linkedin: { authorUrn: "urn:li:person:author" } },
  timezone: "Asia/Kolkata",
  sources: { version: 1 },
}

describe("protected profile route", () => {
  beforeEach(() => setupAccess.mockReset())

  it("requires setup access and rejects cross-origin changes", async () => {
    setupAccess.mockResolvedValue(false)
    expect((await handleUserProfile(new Request("https://kipp.test/admin/profile"), env())).status).toBe(403)
    setupAccess.mockResolvedValue(true)
    const response = await handleUserProfile(
      new Request("https://kipp.test/admin/profile", {
        method: "POST",
        headers: { Origin: "https://attacker.test", "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "migrate", ...profileInput }),
      }),
      env(),
    )
    expect(response.status).toBe(403)
  })

  it("bounds streamed profile request bodies without trusting Content-Length", async () => {
    setupAccess.mockResolvedValue(true)
    const response = await handleUserProfile(
      new Request("https://kipp.test/admin/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: `{"padding":"${"x".repeat(17_000)}"}`,
      }),
      env(),
    )
    expect(response.status).toBe(413)
  })

  it("creates once by explicit migration and requires the current revision for replacement", async () => {
    setupAccess.mockResolvedValue(true)
    const bindings = env()
    const request = () =>
      new Request("https://kipp.test/admin/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "migrate", ...profileInput }),
      })
    const first = await handleUserProfile(request(), bindings)
    expect(first.status).toBe(200)
    expect((await handleUserProfile(request(), bindings)).status).toBe(400)
    const update = await handleUserProfile(
      new Request("https://kipp.test/admin/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: 1, ...profileInput, timezone: null }),
      }),
      bindings,
    )
    expect(update.status).toBe(200)
    const stale = await handleUserProfile(
      new Request("https://kipp.test/admin/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: 1, ...profileInput }),
      }),
      bindings,
    )
    expect(stale.status).toBe(400)
    expect(stale.headers.get("Cache-Control")).toBe("no-store")
  })

  it("exposes only revision metadata to the protected operator when stored profile JSON is invalid", async () => {
    setupAccess.mockResolvedValue(true)
    const bindings = env()
    const created = await handleUserProfile(
      new Request("https://kipp.test/admin/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "migrate", ...profileInput }),
      }),
      bindings,
    )
    expect(created.status).toBe(200)
    await bindings.APP_DB?.prepare("UPDATE user_profile SET destinations_json = '{\"version\":2}'").bind().run()
    const response = await handleUserProfile(new Request("https://kipp.test/admin/profile"), bindings)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ profile: null, invalid: true, revision: 1 })
  })

  it("returns a safe server error for unexpected profile storage failures", async () => {
    setupAccess.mockResolvedValue(true)
    const bindings = env()
    bindings.APP_DB = {
      prepare: () => ({ bind: () => ({ run: () => Promise.reject(new Error("storage detail")) }) }),
    } as unknown as D1Database
    const response = await handleUserProfile(
      new Request("https://kipp.test/admin/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "migrate", ...profileInput }),
      }),
      bindings,
    )
    expect(response.status).toBe(503)
    const body = await response.text()
    expect(body).toContain("Profile storage is unavailable")
    expect(body).not.toContain("storage detail")
    expect(body).not.toContain("unchanged")
  })
})
