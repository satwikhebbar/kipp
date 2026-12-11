import { IANAZone } from "luxon"
import { z } from "zod"
import type { Env } from "./types"

const MAX_PROFILE_IDENTIFIER_LENGTH = 128

const linkedinSchema = z
  .object({
    authorUrn: z
      .string()
      .regex(/^urn:li:person:[A-Za-z0-9_-]+$/)
      .optional(),
  })
  .strict()
const bufferSchema = z
  .object({ substackChannelId: z.string().min(1).max(MAX_PROFILE_IDENTIFIER_LENGTH).optional() })
  .strict()
const destinationSchema = z
  .object({ version: z.literal(1), linkedin: linkedinSchema.optional(), buffer: bufferSchema.optional() })
  .strict()
const sourceSchema = z
  .object({
    version: z.literal(1),
    substack: z
      .object({
        rssUrl: z
          .string()
          .url()
          .refine((value) => ["http:", "https:"].includes(new URL(value).protocol))
          .optional(),
      })
      .strict()
      .optional(),
    notion: z
      .object({ ideasDataSourceId: z.string().min(1).max(MAX_PROFILE_IDENTIFIER_LENGTH).optional() })
      .strict()
      .optional(),
  })
  .strict()

export type ProfileDestinations = z.infer<typeof destinationSchema>
export type ProfileSources = z.infer<typeof sourceSchema>
export interface UserProfile {
  id: string
  telegramBotId: string
  telegramUserId: string
  destinations: ProfileDestinations
  timezone: string | null
  sources: ProfileSources
  revision: number
  createdAt: number
  updatedAt: number
}

export interface UserProfileExpectation {
  profileId?: string
  telegramBotId?: string
  ownerTelegramId?: string
  linkedinAuthorUrn?: string | null
  bufferChannelId?: string | null
  notionDataSourceId?: string | null
}

export interface UserProfileIdentity {
  profileId: string
  telegramBotId: string
  ownerTelegramId: string
}

interface ProfileRow {
  user_id: string
  telegram_bot_id: string
  telegram_user_id: string
  destinations_json: string
  timezone: string | null
  sources_json: string
  revision: number
  created_at: number
  updated_at: number
}

export class ProfileConfigurationError extends Error {
  constructor(message = "User profile is missing or invalid. Ask the operator to configure the Kipp profile.") {
    super(message)
    this.name = "ProfileConfigurationError"
  }
}

/** Returns the numeric account prefix from a Telegram bot token without retaining the token. */
export function telegramBotId(token: string): string {
  const id = token.split(":", 1)[0]
  if (!/^\d+$/.test(id)) throw new ProfileConfigurationError("The configured Telegram bot token has an invalid bot ID.")
  return id
}

/** Validates an IANA timezone for Calendar's event timeZone field and permits the legacy unset state. */
function timezoneIsValid(value: string | null): boolean {
  if (value === null) return true
  return value === "UTC" || (value.includes("/") && IANAZone.isValidZone(value))
}

/** Reads revision metadata without decoding configuration, for protected operator recovery only. */
export async function getStoredProfileRevision(env: Env): Promise<number | null> {
  if (!env.APP_DB) throw new ProfileConfigurationError("The Kipp application database is unavailable.")
  const row = await env.APP_DB.prepare("SELECT revision FROM user_profile WHERE singleton_key = 'primary'")
    .bind()
    .first<{ revision: number }>()
  return row?.revision ?? null
}

/** Decodes and validates the persisted profile, failing closed on corrupt data. */
function decode(row: ProfileRow): UserProfile {
  try {
    const destinations = destinationSchema.parse(JSON.parse(row.destinations_json))
    const sources = sourceSchema.parse(JSON.parse(row.sources_json))
    if (!timezoneIsValid(row.timezone) || !row.telegram_bot_id || !row.telegram_user_id || !row.user_id)
      throw new Error("invalid profile fields")
    return {
      id: row.user_id,
      telegramBotId: row.telegram_bot_id,
      telegramUserId: row.telegram_user_id,
      destinations,
      timezone: row.timezone,
      sources,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  } catch {
    throw new ProfileConfigurationError(
      "The saved Kipp profile is invalid. Correct it through the protected profile setup endpoint.",
    )
  }
}

/** Loads the singleton profile, returning null only when it has not been created. */
export async function getUserProfile(env: Env): Promise<UserProfile | null> {
  if (!env.APP_DB) throw new ProfileConfigurationError("The Kipp application database is unavailable.")
  const row = await env.APP_DB.prepare("SELECT * FROM user_profile WHERE singleton_key = 'primary'")
    .bind()
    .first<ProfileRow>()
  return row ? decode(row) : null
}

/** Checks that a workflow carries all three values needed to bind it to a profile. */
export function hasCompleteUserProfileIdentity(value: unknown): value is UserProfileIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const identity = value as Record<string, unknown>
  return [identity.profileId, identity.telegramBotId, identity.ownerTelegramId].every(
    (field) => typeof field === "string" && field.trim().length > 0,
  )
}

/** Loads the configured profile only when it still matches an approved workflow identity and destination. */
export async function getMatchingUserProfile(env: Env, expected: UserProfileExpectation): Promise<UserProfile | null> {
  const profile = await getUserProfile(env)
  if (!profile || !isConfiguredProfile(profile, env) || !userProfileMatches(profile, expected)) return null
  return profile
}

/** Requires a configured profile, returning null only when its workflow identity or destination changed. */
export async function requireMatchingUserProfile(
  env: Env,
  expected: UserProfileExpectation,
): Promise<UserProfile | null> {
  const profile = await requireUserProfile(env)
  return userProfileMatches(profile, expected) ? profile : null
}

/** Compares a loaded profile with the identity and destination captured by a workflow. */
export function userProfileMatches(profile: UserProfile, expected: UserProfileExpectation): boolean {
  return (
    (expected.profileId === undefined || profile.id === expected.profileId) &&
    (expected.telegramBotId === undefined || profile.telegramBotId === expected.telegramBotId) &&
    (expected.ownerTelegramId === undefined || profile.telegramUserId === expected.ownerTelegramId) &&
    (expected.linkedinAuthorUrn === undefined ||
      (profile.destinations.linkedin?.authorUrn ?? null) === expected.linkedinAuthorUrn) &&
    (expected.bufferChannelId === undefined ||
      (profile.destinations.buffer?.substackChannelId ?? null) === expected.bufferChannelId) &&
    (expected.notionDataSourceId === undefined ||
      (profile.sources.notion?.ideasDataSourceId ?? null) === expected.notionDataSourceId)
  )
}

/** Checks that the profile owner and bot match this deployment's configured identity. */
function isConfiguredProfile(profile: UserProfile, env: Env): boolean {
  const owner = env.TELEGRAM_ALLOWED_USER_ID?.trim()
  return Boolean(
    owner && profile.telegramUserId === owner && profile.telegramBotId === telegramBotId(env.TELEGRAM_BOT_TOKEN),
  )
}

/** Loads a profile and verifies its bot and owner against deployment configuration. */
export async function requireUserProfile(env: Env): Promise<UserProfile> {
  const profile = await getUserProfile(env)
  if (!profile || !isConfiguredProfile(profile, env))
    throw new ProfileConfigurationError(
      "Kipp profile, Telegram bot, and TELEGRAM_ALLOWED_USER_ID must be configured to the same owner.",
    )
  return profile
}

/** Validates profile data supplied to the protected operator endpoint. */
export function validateProfileInput(value: unknown): Omit<UserProfile, "id" | "revision" | "createdAt" | "updatedAt"> {
  const schema = z
    .object({
      telegramBotId: z.string().regex(/^\d+$/),
      telegramUserId: z.string().regex(/^\d+$/),
      destinations: destinationSchema,
      timezone: z.string().nullable().refine(timezoneIsValid, "timezone must be supported by the runtime"),
      sources: sourceSchema,
    })
    .strict()
  return schema.parse(value)
}

/** Creates the singleton once from explicitly supplied legacy configuration. */
export async function createMigratedProfile(
  env: Env,
  input: ReturnType<typeof validateProfileInput>,
): Promise<UserProfile> {
  if (!env.APP_DB) throw new ProfileConfigurationError("The Kipp application database is unavailable.")
  const now = Date.now()
  const id = crypto.randomUUID()
  const result = await env.APP_DB.prepare(`INSERT OR IGNORE INTO user_profile
    (singleton_key, user_id, telegram_bot_id, telegram_user_id, destinations_json, timezone, sources_json, revision, created_at, updated_at)
    VALUES ('primary', ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
    .bind(
      id,
      input.telegramBotId,
      input.telegramUserId,
      JSON.stringify(input.destinations),
      input.timezone,
      JSON.stringify(input.sources),
      now,
      now,
    )
    .run()
  if (!result.meta.changes)
    throw new ProfileConfigurationError("A Kipp profile already exists; create-only migration left it unchanged.")
  return (await getUserProfile(env)) as UserProfile
}

/** Replaces mutable profile configuration only when revision and owner still match. */
export async function replaceUserProfile(
  env: Env,
  revision: number,
  input: ReturnType<typeof validateProfileInput>,
): Promise<UserProfile> {
  if (!env.APP_DB) throw new ProfileConfigurationError("The Kipp application database is unavailable.")
  const now = Date.now()
  const result =
    await env.APP_DB.prepare(`UPDATE user_profile SET destinations_json = ?, timezone = ?, sources_json = ?,
    revision = revision + 1, updated_at = ? WHERE singleton_key = 'primary' AND revision = ? AND telegram_bot_id = ? AND telegram_user_id = ?`)
      .bind(
        JSON.stringify(input.destinations),
        input.timezone,
        JSON.stringify(input.sources),
        now,
        revision,
        input.telegramBotId,
        input.telegramUserId,
      )
      .run()
  if (!result.meta.changes)
    throw new ProfileConfigurationError(
      "Profile revision or identity changed. Reload the current profile before saving.",
    )
  return (await getUserProfile(env)) as UserProfile
}
