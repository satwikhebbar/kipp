import type { Env } from "../core/types"
import {
  createMigratedProfile,
  getStoredProfileRevision,
  getUserProfile,
  replaceUserProfile,
  telegramBotId,
  validateProfileInput,
} from "../core/user-profile"
import { HTTP_STATUS } from "../runtime/http"
import { hasSetupAccess } from "./oauth"

const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" }
const MAX_PROFILE_REQUEST_BYTES = 16_384
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers })

/** Read the current profile, preserving the recovery response for invalid stored profile data. */
async function readProfile(env: Env): Promise<Response> {
  try {
    return reply({ profile: await getUserProfile(env) })
  } catch (error) {
    if (error instanceof Error && error.name === "ProfileConfigurationError") {
      try {
        return reply({ profile: null, invalid: true, revision: await getStoredProfileRevision(env) })
      } catch {
        // Fall through to the storage-unavailable response.
      }
    }
    return reply({ error: "Profile storage is unavailable." }, HTTP_STATUS.SERVICE_UNAVAILABLE)
  }
}

/** Parse a bounded JSON request body, returning an HTTP error response when it is invalid. */
async function readProfileRequestBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json"))
    return reply({ error: "Send profile data as application/json." }, HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE)
  const length = Number(request.headers.get("Content-Length") ?? 0)
  if (length > MAX_PROFILE_REQUEST_BYTES)
    return reply({ error: "Profile request is too large." }, HTTP_STATUS.PAYLOAD_TOO_LARGE)

  try {
    const reader = request.body?.getReader()
    if (!reader) return reply({ error: "Profile request must contain valid, bounded JSON." }, HTTP_STATUS.BAD_REQUEST)
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      totalBytes += chunk.value.byteLength
      if (totalBytes > MAX_PROFILE_REQUEST_BYTES) {
        await reader.cancel()
        return reply({ error: "Profile request is too large." }, HTTP_STATUS.PAYLOAD_TOO_LARGE)
      }
      chunks.push(chunk.value)
    }
    const bytes = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON body must be an object")
    return parsed as Record<string, unknown>
  } catch {
    return reply({ error: "Profile request must contain valid, bounded JSON." }, HTTP_STATUS.BAD_REQUEST)
  }
}

/** Validate and persist a profile create or revision-checked replacement request. */
async function writeProfile(request: Request, env: Env): Promise<Response> {
  const body = await readProfileRequestBody(request)
  if (body instanceof Response) return body

  try {
    const { operation, expectedRevision, ...data } = body
    const input = validateProfileInput(data)
    const owner = env.TELEGRAM_ALLOWED_USER_ID?.trim()
    if (!owner || owner !== input.telegramUserId || telegramBotId(env.TELEGRAM_BOT_TOKEN) !== input.telegramBotId)
      return reply(
        { error: "Profile owner and bot must match the configured Telegram allowlist and bot." },
        HTTP_STATUS.BAD_REQUEST,
      )
    const profile =
      request.method === "POST"
        ? operation === "migrate"
          ? await createMigratedProfile(env, input)
          : null
        : request.method === "PUT" && Number.isInteger(expectedRevision) && Number(expectedRevision) > 0
          ? await replaceUserProfile(env, Number(expectedRevision), input)
          : null
    if (!profile)
      return reply(
        {
          error:
            "Use POST with operation=migrate for create-only migration or PUT with expectedRevision for replacement.",
        },
        HTTP_STATUS.BAD_REQUEST,
      )
    return reply({ profile })
  } catch (error) {
    const validationError =
      error instanceof Error && (error.name === "ZodError" || error.name === "ProfileConfigurationError")
    return reply(
      {
        error: validationError ? error.message : "Profile storage is unavailable; verify the profile before retrying.",
      },
      validationError ? HTTP_STATUS.BAD_REQUEST : HTTP_STATUS.SERVICE_UNAVAILABLE,
    )
  }
}

/** Protected profile read/create/update API. POST is create-only migration; PUT is revision-checked replacement. */
export async function handleUserProfile(request: Request, env: Env): Promise<Response> {
  if (!(await hasSetupAccess(request, env)))
    return reply({ error: "Profile setup requires authentication." }, HTTP_STATUS.FORBIDDEN)
  const origin = request.headers.get("Origin")
  if (origin && origin !== new URL(request.url).origin)
    return reply({ error: "Cross-origin profile changes are not allowed." }, HTTP_STATUS.FORBIDDEN)
  if (request.method === "GET") return readProfile(env)
  return writeProfile(request, env)
}
