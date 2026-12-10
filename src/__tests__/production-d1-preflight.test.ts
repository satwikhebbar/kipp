import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const script = "tools/check-production-d1-bindings.mjs"
const mealId = "466f87cc-c58c-4103-aa46-c20169b57d6e"
const appId = "f1b7ae20-4d50-4b62-8f3e-375bf201d8d7"
const manifest = (databaseId: string) =>
  `[[d1_databases]]\nbinding = "MEAL_PLANNING_DB"\ndatabase_id = "${mealId}"\n\n[[d1_databases]]\nbinding = "APP_DB"\ndatabase_id = "${databaseId}"\n`

async function check(config: string) {
  const directory = await mkdtemp(join(tmpdir(), "kipp-d1-preflight-"))
  const path = join(directory, "wrangler.prod.toml")
  try {
    await writeFile(path, config)
    try {
      execFileSync("node", [script, path], { encoding: "utf8", stdio: "pipe" })
      return { ok: true, message: "" }
    } catch (error) {
      const result = error as { stderr?: string }
      return { ok: false, message: result.stderr ?? "" }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

describe("production D1 binding preflight", () => {
  it("rejects placeholder, malformed, missing and duplicate required database IDs", async () => {
    expect(await check(manifest("00000000-0000-0000-0000-000000000000"))).toMatchObject({
      ok: false,
      message: expect.stringContaining("APP_DB has no provisioned database_id"),
    })
    expect(await check(manifest("not-an-id"))).toMatchObject({
      ok: false,
      message: expect.stringContaining("APP_DB has no provisioned database_id"),
    })
    expect(await check(`[[d1_databases]]\nbinding = "APP_DB"\ndatabase_id = "${appId}"\n`)).toMatchObject({
      ok: false,
      message: expect.stringContaining("MEAL_PLANNING_DB"),
    })
    expect(
      await check(`${manifest(appId)}\n[[d1_databases]]\nbinding = "APP_DB"\ndatabase_id = "${appId}"`),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining("exactly one"),
    })
  })

  it("accepts both configured non-placeholder Cloudflare database IDs", async () => {
    expect(await check(manifest(appId))).toMatchObject({ ok: true })
  })

  it("accepts a provisioned tracked manifest and rejects its placeholder form", async () => {
    const config = await readFile("wrangler.prod.toml", "utf8")
    const current = await check(config)
    const appId = config.match(/binding\s*=\s*["']APP_DB["'][\s\S]*?database_id\s*=\s*["']([^"']+)["']/)?.[1]
    if (appId === "00000000-0000-0000-0000-000000000000")
      expect(current).toMatchObject({
        ok: false,
        message: expect.stringContaining("APP_DB has no provisioned database_id"),
      })
    else expect(current).toMatchObject({ ok: true })
  })
})
