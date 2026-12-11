import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../core/types"
import {
  createMigratedProfile,
  getUserProfile,
  hasCompleteUserProfileIdentity,
  ProfileConfigurationError,
  replaceUserProfile,
  requireUserProfile,
  userProfileMatches,
  validateProfileInput,
} from "../core/user-profile"
import { createD1TestDbFromDirectory } from "./d1-test-db"

afterEach(() => vi.restoreAllMocks())

function emptyEnv() {
  const { db, d1 } = createD1TestDbFromDirectory("app-migrations")
  const env = { APP_DB: d1, TELEGRAM_BOT_TOKEN: "123:secret", TELEGRAM_ALLOWED_USER_ID: "42" } as unknown as Env
  return { db, env }
}

const input = () =>
  validateProfileInput({
    telegramBotId: "123",
    telegramUserId: "42",
    timezone: "Asia/Kolkata",
    destinations: {
      version: 1,
      linkedin: { authorUrn: "urn:li:person:author" },
      buffer: { substackChannelId: "channel" },
    },
    sources: {
      version: 1,
      substack: { rssUrl: "https://example.test/feed" },
      notion: { ideasDataSourceId: "data-source" },
    },
  })

describe("user profile storage", () => {
  it("requires complete workflow identity bindings and compares each value", async () => {
    const { env } = emptyEnv()
    const profile = await createMigratedProfile(env, input())
    const identity = {
      profileId: profile.id,
      telegramBotId: profile.telegramBotId,
      ownerTelegramId: profile.telegramUserId,
    }

    expect(hasCompleteUserProfileIdentity(undefined)).toBe(false)
    expect(hasCompleteUserProfileIdentity({})).toBe(false)
    expect(hasCompleteUserProfileIdentity({ profileId: profile.id })).toBe(false)
    expect(hasCompleteUserProfileIdentity({ ...identity, ownerTelegramId: " " })).toBe(false)
    expect(hasCompleteUserProfileIdentity(identity)).toBe(true)
    expect(userProfileMatches(profile, identity)).toBe(true)
    expect(userProfileMatches(profile, { ...identity, profileId: "other-profile" })).toBe(false)
    expect(userProfileMatches(profile, { ...identity, telegramBotId: "999" })).toBe(false)
    expect(userProfileMatches(profile, { ...identity, ownerTelegramId: "99" })).toBe(false)
  })

  it("creates a create-only profile and rejects a repeat without changing it", async () => {
    const { env } = emptyEnv()
    const first = await createMigratedProfile(env, input())
    await expect(createMigratedProfile(env, input())).rejects.toThrow("already exists")
    expect(await getUserProfile(env)).toEqual(first)
    expect(await requireUserProfile(env)).toEqual(first)
  })

  it("keeps identity stable across revision-checked full replacements", async () => {
    const { env } = emptyEnv()
    const first = await createMigratedProfile(env, input())
    const replacement = validateProfileInput({ ...input(), timezone: null, destinations: { version: 1 } })
    const updated = await replaceUserProfile(env, first.revision, replacement)
    expect(updated.id).toBe(first.id)
    expect(updated.revision).toBe(2)
    expect(updated.destinations).toEqual({ version: 1 })
    await expect(replaceUserProfile(env, first.revision, input())).rejects.toThrow("revision or identity changed")
  })

  it("fails closed on unsupported JSON and owner or bot mismatch", async () => {
    const { db, env } = emptyEnv()
    await createMigratedProfile(env, input())
    db.prepare("UPDATE user_profile SET destinations_json = '{\"version\":2}'").run()
    await expect(getUserProfile(env)).rejects.toBeInstanceOf(ProfileConfigurationError)
    db.prepare("UPDATE user_profile SET destinations_json = '{\"version\":1}', telegram_user_id = '99'").run()
    await expect(requireUserProfile(env)).rejects.toThrow("same owner")
    db.prepare("UPDATE user_profile SET telegram_user_id = '42', telegram_bot_id = '999'").run()
    await expect(requireUserProfile(env)).rejects.toThrow("same owner")
  })

  it("rejects unknown fields, non-IANA timezones, destinations, and source URLs", () => {
    expect(() => validateProfileInput({ ...input(), extra: true })).toThrow()
    expect(() => validateProfileInput({ ...input(), timezone: "Mars/Olympus" })).toThrow()
    expect(validateProfileInput({ ...input(), timezone: "UTC" }).timezone).toBe("UTC")
    expect(() => validateProfileInput({ ...input(), timezone: "GMT" })).toThrow()
    expect(() => validateProfileInput({ ...input(), timezone: "+05:30" })).toThrow()
    expect(() =>
      validateProfileInput({ ...input(), destinations: { version: 1, linkedin: { authorUrn: "" } } }),
    ).toThrow()
    expect(() =>
      validateProfileInput({ ...input(), sources: { version: 1, substack: { rssUrl: "file:///etc/passwd" } } }),
    ).toThrow()
  })

  it.each([
    "+05",
    "+0500",
    "+05:00",
    "+0530",
    "+05:30",
  ])("fails closed on previously stored numeric timezone offset %s", async (timezone) => {
    const { db, env } = emptyEnv()
    await createMigratedProfile(env, input())
    db.prepare("UPDATE user_profile SET timezone = ? WHERE singleton_key = 'primary'").run(timezone)
    await expect(requireUserProfile(env)).rejects.toBeInstanceOf(ProfileConfigurationError)
  })
})
