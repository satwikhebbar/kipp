import { CALENDAR_HELP } from "../calendar/messages"
import { deterministicWorkflowId, startDeterministicWorkflow, startEditWorkflow } from "../core/edit-workflow"
import { createIdeaIngest } from "../core/idea-ingest"
import { createInteractionRouter } from "../core/interaction-router-client"
import { CALENDAR_INVITE_CALLBACK_PREFIX, calendarInviteEventType, type Env, INTERACTION_KIND } from "../core/types"
import { ProfileConfigurationError, requireUserProfile } from "../core/user-profile"
import { createProfileNotionClient, NotionError } from "../integrations/notion"
import { createTelegramClient, TELEGRAM_NOTIFY_TIMEOUT_MS } from "../integrations/telegram"
import { createIdeaManager, parseIdeaId } from "../linkedin/ideas/manager"
import {
  MEAL_AGENT_UNAVAILABLE,
  MEAL_HELP,
  MEAL_PLAN_ENDED,
  MEAL_PLAN_GENERATING,
  MEAL_STALE_PLAN,
} from "../meal-planning/messages"
import { createSettingsLaunchReference } from "../meal-planning/mini-app-auth"
import { MEAL_RETRY_CALLBACK_PREFIX } from "../meal-planning/retry-store"
import { createMealPlanningStore } from "../meal-planning/store"
import { handleTelegramMealRetry } from "../meal-planning/telegram-retry"
import type { MealPlanningWorkflowParams } from "../meal-planning/workflow"
import { firstNoteUrl } from "../notes/links"
import type { NotesWorkflowParams } from "../notes/types"
import { logRuntime } from "../runtime/logging"
import { userFacingFailureMessage } from "../runtime/user-failures"

const LABEL_TRUNCATE_LENGTH = 80
const ASCII_SPACE_CODE_POINT = 32
const MILLISECONDS_PER_SECOND = 1_000
const UNKNOWN_COMMAND_MESSAGE =
  "Unknown command. Use /add <text>, /generate [idea id], /note <thoughts>, /calendar <request>, /mealplan <request>, /mealsettings, or tap inline buttons."

class NotesTransportError extends Error {}
class CalendarInviteDeliveryError extends Error {}
class CalendarInviteRoutingError extends Error {}

interface TelegramMessageEntity {
  type: string
  offset: number
  length: number
  url?: string
}

interface TelegramUser {
  id: number
  is_bot?: boolean
  first_name?: string
}

interface TelegramMessage {
  message_id: number
  date: number
  from?: TelegramUser
  chat: { id: number; type: string }
  text?: string
  entities?: TelegramMessageEntity[]
  reply_to_message?: {
    message_id: number
    from?: TelegramUser
  }
}

interface TelegramCallbackQuery {
  id: string
  from: { id: number }
  message?: { message_id: number; chat: { id: number } }
  data?: string
}

interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
  callback_query?: TelegramCallbackQuery
}

interface TelegramCommand {
  name: string
  argument: string
}

const KNOWN_TELEGRAM_COMMANDS = new Set(["add", "generate", "note", "calendar", "mealplan", "mealsettings"])

/** Builds the Mini App shell URL only from a configured public HTTPS origin. */
function mealSettingsBaseUrl(origin: string | undefined): string | null {
  if (!origin?.trim()) return null
  try {
    const configured = new URL(origin)
    if (configured.protocol !== "https:" || configured.username || configured.password) return null
    return new URL("/mini-app", configured.origin).toString()
  } catch {
    return null
  }
}

/** Reads a Telegram slash command from its bot_command entity, with a text fallback for test and legacy updates. */
function telegramCommand(message: TelegramMessage): TelegramCommand | null {
  const text = message.text
  if (!text) return null
  const entity = message.entities?.find((candidate) => candidate.type === "bot_command" && candidate.offset === 0)
  const token = entity ? text.slice(0, entity.length) : text.match(/^\/[^\s]+/u)?.[0]
  if (!token) return null
  const parsed = token.match(/^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?$/iu)
  if (!parsed) return null
  const remainder = text.slice(token.length)
  if (remainder && !/^\s/u.test(remainder)) return null
  return { name: parsed[1].toLowerCase(), argument: remainder.trim() }
}

/** Produces privacy-safe command-boundary metadata without retaining message text or command arguments. */
function telegramIngressDetails(
  message: TelegramMessage,
  command: TelegramCommand | null,
): Readonly<Record<string, string | number | boolean>> {
  const text = message.text ?? ""
  const commandEntity = message.entities?.find((candidate) => candidate.type === "bot_command")
  const fallbackTokenLength = text.match(/^\/[^\s]+/u)?.[0].length ?? 0
  const tokenLength = commandEntity?.offset === 0 ? commandEntity.length : fallbackTokenLength
  const separatorCodePoint = tokenLength > 0 && tokenLength < text.length ? (text.codePointAt(tokenLength) ?? -1) : -1
  const separatorKind =
    separatorCodePoint === -1
      ? "end-or-unavailable"
      : separatorCodePoint === ASCII_SPACE_CODE_POINT
        ? "ascii-space"
        : /^\s$/u.test(String.fromCodePoint(separatorCodePoint))
          ? "other-whitespace"
          : "non-whitespace"
  const commandToken = tokenLength > 0 ? text.slice(0, tokenLength) : ""
  return {
    messageId: message.message_id,
    chatType: message.chat.type,
    textLength: text.length,
    startsWithSlash: text.startsWith("/"),
    commandEntityPresent: Boolean(commandEntity),
    commandEntityOffset: commandEntity?.offset ?? -1,
    commandEntityLength: commandEntity?.length ?? 0,
    botAddressed: commandToken.includes("@"),
    separatorKind,
    separatorCodePoint,
    parsedCommand: command ? (KNOWN_TELEGRAM_COMMANDS.has(command.name) ? command.name : "other") : "none",
    calendarParsed: command?.name === "calendar",
    replyToBot: message.reply_to_message?.from?.is_bot === true,
  }
}

/** Checks if a Telegram user ID is allowed, or allows all if no restriction is configured. */
function verifyUser(env: Env, userId: number): boolean {
  if (!env.TELEGRAM_ALLOWED_USER_ID) return true
  return String(userId) === env.TELEGRAM_ALLOWED_USER_ID
}

/** Handles an incoming Telegram webhook update. */
export async function handleTelegramWebhook(request: Request, env: Env): Promise<Response> {
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token")
  if (secret !== env.TELEGRAM_WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 })

  let raw: string
  try {
    raw = await request.text()
  } catch {
    return new Response("invalid body", { status: 400 })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return new Response("invalid body", { status: 400 })
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return new Response("invalid body", { status: 400 })
  const update = parsed as TelegramUpdate
  logRuntime(env, { event: "telegram-update", outcome: "started" })

  if (update.callback_query) {
    const cq = update.callback_query
    if (!verifyUser(env, cq.from.id)) return new Response("Forbidden", { status: 403 })
    if (cq.data?.startsWith(MEAL_RETRY_CALLBACK_PREFIX)) return handleTelegramMealRetry(env, cq)

    try {
      const tg = createTelegramClient(env.TELEGRAM_BOT_TOKEN)
      if (cq.data?.startsWith(CALENDAR_INVITE_CALLBACK_PREFIX)) {
        // Telegram may reject an old callback query when redelivering the update.
        await tg.answerCallbackQuery(cq.id, undefined, AbortSignal.timeout(TELEGRAM_NOTIFY_TIMEOUT_MS)).catch(() => {})
      } else {
        await tg.answerCallbackQuery(cq.id)
      }

      if (cq.data && cq.message)
        await dispatchRoutedInteraction(
          env,
          cq.message.chat.id,
          cq.from.id,
          {
            telegramUpdateId: update.update_id,
            callbackToken: cq.data,
          },
          new URL(request.url).origin,
        )

      logRuntime(env, { event: "telegram-callback", outcome: "succeeded" })
      return new Response("OK")
    } catch (err) {
      if (err instanceof NotesTransportError || cq.data?.startsWith("n:"))
        return new Response("Retry Notes delivery", { status: 503 })
      if (err instanceof CalendarInviteRoutingError) await handleBoundaryError(env, cq.message?.chat.id, err)
      if (err instanceof CalendarInviteDeliveryError || err instanceof CalendarInviteRoutingError)
        return new Response("Retry Calendar delivery", { status: 503 })
      return handleBoundaryError(env, cq.message?.chat.id, err)
    }
  }

  if (update.message) {
    return handleMessage(update.message, env, new URL(request.url).origin, update.update_id)
  }

  return new Response("OK")
}

/** Processes a Telegram message: commands, replies, and routed interactions. */
async function handleMessage(msg: TelegramMessage, env: Env, setupOrigin: string, updateId: number): Promise<Response> {
  if (!msg.text || !msg.from || msg.from.is_bot) return new Response("OK")
  if (!verifyUser(env, msg.from.id)) return new Response("Forbidden", { status: 403 })

  try {
    const tg = createTelegramClient(env.TELEGRAM_BOT_TOKEN)
    const command = telegramCommand(msg)
    logRuntime(env, {
      event: "telegram-message-ingress",
      outcome: "started",
      details: telegramIngressDetails(msg, command),
    })

    if (msg.reply_to_message?.from?.is_bot) {
      await dispatchRoutedInteraction(
        env,
        msg.chat.id,
        msg.from.id,
        {
          telegramUpdateId: msg.message_id,
          notesUpdateId: updateId,
          firstUrl: firstNoteUrl(msg.text ?? "", msg.entities),
          messageId: msg.message_id,
          replyToMessageId: msg.reply_to_message.message_id,
          text: msg.text,
        },
        setupOrigin,
      )
      return new Response("OK")
    }

    if (command?.name === "note") {
      if (!command.argument) {
        await tg.sendMessage(msg.chat.id, "Use /note <raw thoughts> to draft a Note for review.", { plainText: true })
        return new Response("OK")
      }
      if (!env.NOTES_WORKFLOW || !env.BUFFER_PUBLICATIONS) {
        await tg.sendMessage(
          msg.chat.id,
          "Notes is not configured. Ask the operator to enable the Notes workflow and connect Buffer.",
          { plainText: true },
        )
        return new Response("OK")
      }
      const profile = await requireUserProfile(env)
      const params: NotesWorkflowParams = {
        chatId: String(msg.chat.id),
        userId: String(msg.from.id),
        requestText: command.argument,
        firstUrl: firstNoteUrl(msg.text ?? "", msg.entities),
        telegramMessageId: msg.message_id,
        receivedAtMs: Date.now(),
        profileIdentity: {
          profileId: profile.id,
          telegramBotId: profile.telegramBotId,
          ownerTelegramId: profile.telegramUserId,
        },
      }
      try {
        await startEditWorkflow(env.NOTES_WORKFLOW, `note:${msg.chat.id}:${msg.message_id}`, params)
      } catch {
        throw new NotesTransportError("Notes invocation unavailable")
      }
      return new Response("OK")
    }

    if (command?.name === "generate") {
      logRuntime(env, { event: "linkedin-generation-request", outcome: "started" })
      const requestedId = command.argument
      if (requestedId && parseIdeaId(requestedId) === null) {
        await tg.sendMessage(msg.chat.id, "Idea id must be a positive whole number.")
        return new Response("OK")
      }
      const profile = await requireUserProfile(env)
      const manager = createIdeaManager(await createProfileNotionClient(env))
      const idea = requestedId ? await manager.getIdeaByIdeaId(requestedId) : await manager.getNextIdea()
      if (!idea) {
        await tg.sendMessage(
          msg.chat.id,
          requestedId ? `No idea found with id ${requestedId}.` : "No raw ideas to generate from.",
        )
        return new Response("OK")
      }
      if (idea.status !== "raw") {
        await tg.sendMessage(msg.chat.id, `Idea #${idea.id} is not raw.`)
        return new Response("OK")
      }
      const ingest = createIdeaIngest(env)
      const result = await ingest.start({
        pageId: idea.pageId,
        ideaId: idea.id,
        source: idea.source,
        identity: {
          profileId: profile.id,
          telegramBotId: profile.telegramBotId,
          ownerTelegramId: profile.telegramUserId,
        },
      })
      const verb = result.alreadyStarted ? "Workflow already running" : "Started workflow"
      const label =
        idea.title ??
        ("body" in idea && typeof idea.body === "string" ? idea.body.slice(0, LABEL_TRUNCATE_LENGTH) : "Untitled")
      await tg.sendMessage(msg.chat.id, `${verb} for idea #${idea.id}: ${label}`)
      logRuntime(env, { event: "linkedin-generation-request", outcome: "succeeded" })
      return new Response("OK")
    }

    if (command?.name === "calendar" && !command.argument) {
      await tg.sendMessage(msg.chat.id, CALENDAR_HELP)
      return new Response("OK")
    }

    if (command?.name === "calendar") {
      const requestText = command.argument
      if (!env.CALENDAR_WORKFLOW) {
        await tg.sendMessage(msg.chat.id, "Calendar scheduling is not configured yet.")
        return new Response("OK")
      }
      await env.CALENDAR_WORKFLOW.create({
        params: { chatId: String(msg.chat.id), requestText, telegramMessageId: msg.message_id, setupOrigin },
      })
      await tg.sendMessage(msg.chat.id, "Scheduling that now.")
      return new Response("OK")
    }

    if (command?.name === "mealplan") {
      if (!command.argument) {
        await tg.sendMessage(msg.chat.id, MEAL_HELP)
        return new Response("OK")
      }
      if (!env.MEAL_PLANNING_WORKFLOW) {
        await tg.sendMessage(msg.chat.id, "Meal planning is not configured yet.")
        return new Response("OK")
      }
      if (!Number.isInteger(msg.date) || !Number.isInteger(updateId))
        return new Response("invalid update", { status: 400 })
      const id = await deterministicWorkflowId("meal-command", `${msg.chat.id}:${msg.message_id}`)
      try {
        await startDeterministicWorkflow(env.MEAL_PLANNING_WORKFLOW, id, {
          chatId: String(msg.chat.id),
          userId: String(msg.from.id),
          requestText: command.argument,
          telegramMessageId: msg.message_id,
          telegramUpdateId: updateId,
          invokedAtMs: msg.date * MILLISECONDS_PER_SECOND,
        } satisfies MealPlanningWorkflowParams)
      } catch {
        logRuntime(env, { workflow: id, event: "meal-planning-start", outcome: "failed", failureCategory: "transport" })
        await tg.sendMessage(msg.chat.id, MEAL_AGENT_UNAVAILABLE).catch(() => {})
        return new Response("Retry meal planning delivery", { status: 503 })
      }
      return new Response("OK")
    }

    if (command?.name === "mealsettings") {
      const allowedUser = env.TELEGRAM_ALLOWED_USER_ID?.trim()
      if (
        msg.chat.type !== "private" ||
        msg.chat.id !== msg.from.id ||
        !allowedUser ||
        String(msg.from.id) !== allowedUser
      ) {
        await tg.sendMessage(msg.chat.id, "Open household settings from your private chat with Kipp.", {
          plainText: true,
        })
        return new Response("OK")
      }
      if (!env.MEAL_PLANNING_DB) {
        await tg.sendMessage(msg.chat.id, "Household settings are not available right now.", { plainText: true })
        return new Response("OK")
      }
      const appUrl = mealSettingsBaseUrl(env.MINI_APP_ORIGIN)
      if (!appUrl) {
        await tg.sendMessage(msg.chat.id, "Household settings are not available right now.", { plainText: true })
        return new Response("OK")
      }
      const store = createMealPlanningStore(env.MEAL_PLANNING_DB)
      await store.loadOrCreateProfile(String(msg.chat.id))
      const launch = await createSettingsLaunchReference(String(msg.from.id), String(msg.chat.id), env)
      const launchUrl = new URL(appUrl)
      launchUrl.searchParams.set("launch", launch.reference)
      await tg.sendMessage(msg.chat.id, "Open household settings:", {
        replyMarkup: {
          inline_keyboard: [[{ text: "Household settings", web_app: { url: launchUrl.toString() } }]],
        },
      })
      return new Response("OK")
    }

    {
      const text = msg.text

      if (command?.name === "add") {
        if (!command.argument) {
          await tg.sendMessage(msg.chat.id, "Usage: /add <idea text>")
          return new Response("OK")
        }
        const ingest = createIdeaIngest(env)
        const result = await ingest.ingest({
          key: `tg:${msg.chat.id}:${msg.message_id}`,
          idea: {
            status: "raw" as const,
            source: "telegram" as const,
            body: command.argument,
            chatId: String(msg.chat.id),
          },
          startWorkflow: false,
        })
        await tg.sendMessage(msg.chat.id, `Saved as idea #${result.ideaId}.`)
        return new Response("OK")
      }

      if (text.startsWith("/")) {
        await tg.sendMessage(msg.chat.id, UNKNOWN_COMMAND_MESSAGE)
        return new Response("OK")
      }

      const routed = await dispatchRoutedInteraction(
        env,
        msg.chat.id,
        msg.from.id,
        {
          telegramUpdateId: msg.message_id,
          notesUpdateId: updateId,
          firstUrl: firstNoteUrl(msg.text ?? "", msg.entities),
          messageId: msg.message_id,
          text,
        },
        setupOrigin,
      )
      if (routed) return new Response("OK")

      if (await dispatchMealFallthrough(env, msg, tg)) return new Response("OK")

      await tg.sendMessage(msg.chat.id, UNKNOWN_COMMAND_MESSAGE)
      return new Response("OK")
    }
  } catch (err) {
    if (err instanceof NotesTransportError) return new Response("Retry Notes delivery", { status: 503 })
    return handleBoundaryError(env, msg.chat.id, err)
  }
}

/** Logs a boundary failure and best-effort notifies the user with safe wording, always acking Telegram. */
async function handleBoundaryError(env: Env, chatId: number | undefined, err: unknown): Promise<Response> {
  logRuntime(env, {
    event: "telegram-update",
    outcome: "failed",
    failureCategory: err instanceof NotionError ? "storage-error" : "unhandled",
  })
  const errorDetails =
    err instanceof Error
      ? {
          name: err.name,
          message: err.message,
          stack: err.stack,
          ...(err.cause === undefined
            ? {}
            : {
                cause:
                  err.cause instanceof Error
                    ? { name: err.cause.name, message: err.cause.message, stack: err.cause.stack }
                    : String(err.cause),
              }),
        }
      : { type: typeof err, value: String(err) }
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      component: "telegram-webhook",
      event: "unhandled-error",
      error: errorDetails,
    }),
  )
  if (env.TELEGRAM_BOT_TOKEN && chatId !== undefined) {
    await createTelegramClient(env.TELEGRAM_BOT_TOKEN)
      .sendMessage(
        chatId,
        err instanceof ProfileConfigurationError
          ? "Kipp profile or Notion source setup needs attention. Please contact the operator."
          : userFacingFailureMessage(err),
        { signal: AbortSignal.timeout(TELEGRAM_NOTIFY_TIMEOUT_MS) },
      )
      .catch(() => {})
  }
  return new Response("OK")
}

/** Resolves an interaction, starting an edit run or delivering to a pending decision wait. */
async function dispatchRoutedInteraction(
  env: Env,
  chatId: number,
  userId: number,
  input: {
    telegramUpdateId: number
    firstUrl?: string | null
    notesUpdateId?: number
    messageId?: number
    callbackToken?: string
    replyToMessageId?: number
    text?: string
  },
  setupOrigin?: string,
): Promise<boolean> {
  const router = createInteractionRouter(env.INTERACTION_ROUTER, chatId)
  // Resolve/retain Notes before touching legacy consume-once routes. No raw event enters error logs.
  if (!input.callbackToken || input.callbackToken.startsWith("n:"))
    try {
      const notes = await router.resolveNotes({
        ...input,
        telegramUpdateId: input.notesUpdateId ?? input.telegramUpdateId,
        userId: String(userId),
        chatId: String(chatId),
        receivedAtMs: Date.now(),
      })
      if (notes.handled) {
        if (notes.event) {
          if (!env.NOTES_WORKFLOW) throw new NotesTransportError("Notes workflow unavailable")
          await (await env.NOTES_WORKFLOW.get(notes.event.workflowId)).sendEvent({
            type: "notes-interaction",
            payload: notes.event,
          })
          await router.acknowledgeNotes(notes.event.deliveryId)
        }
        return true
      }
    } catch {
      throw new NotesTransportError("Notes delivery unavailable")
    }
  const { interaction, reason } = await router.resolve(input).catch((error: unknown) => {
    if (input.callbackToken?.startsWith(CALENDAR_INVITE_CALLBACK_PREFIX))
      throw new CalendarInviteRoutingError("Calendar decision routing unavailable", { cause: error })
    throw error
  })
  const inputKind = input.callbackToken ? "callback" : input.replyToMessageId !== undefined ? "reply" : "plain-text"
  if (!interaction) {
    if (input.callbackToken || (reason && input.replyToMessageId !== undefined)) {
      await createTelegramClient(env.TELEGRAM_BOT_TOKEN).sendMessage(
        chatId,
        "This action has expired, was already used, or was replaced. Please use the latest message or start a new request.",
      )
      return true
    }
    logRuntime(env, { event: "telegram-interaction-route", outcome: "ignored", details: { inputKind } })
    return false
  }
  const workflow = interaction.kind.startsWith("calendar-")
    ? env.CALENDAR_WORKFLOW
    : interaction.kind.startsWith("meal-")
      ? env.MEAL_PLANNING_WORKFLOW
      : env.PIPELINE_WORKFLOW
  if (!workflow) {
    if (interaction.pendingInviteDelivery) throw new CalendarInviteDeliveryError("Calendar workflow unavailable")
    logRuntime(env, {
      workflow: interaction.workflowId,
      interactionId: interaction.interactionId,
      event: "telegram-interaction-route",
      outcome: "not-configured",
      details: { inputKind, interactionKind: interaction.kind },
    })
    return false
  }
  if (
    env.MEAL_PLANNING_DB &&
    interaction.kind.startsWith("meal-") &&
    (interaction.kind === INTERACTION_KIND.MEAL_FEEDBACK ||
      interaction.kind === INTERACTION_KIND.MEAL_FEEDBACK_REPLY ||
      interaction.kind === INTERACTION_KIND.MEAL_VERSION_ACCEPT ||
      interaction.kind === INTERACTION_KIND.MEAL_VERSION_REJECT)
  ) {
    const store = createMealPlanningStore(env.MEAL_PLANNING_DB)
    const active = await store.activePlan(String(chatId))
    if (
      active &&
      (interaction.workflowId !== active.plan.instanceId || interaction.version < active.plan.currentVersion)
    ) {
      await createTelegramClient(env.TELEGRAM_BOT_TOKEN).sendMessage(String(chatId), MEAL_STALE_PLAN, {
        signal: AbortSignal.timeout(TELEGRAM_NOTIFY_TIMEOUT_MS),
      })
      return true
    }
    if (await store.activePlanGeneration(String(chatId))) {
      await createTelegramClient(env.TELEGRAM_BOT_TOKEN).sendMessage(String(chatId), MEAL_PLAN_GENERATING, {
        signal: AbortSignal.timeout(TELEGRAM_NOTIFY_TIMEOUT_MS),
      })
      return true
    }
  }
  if (interaction.edit) {
    const key = `${chatId}:${interaction.interactionId}:${input.telegramUpdateId}`
    if (interaction.kind.startsWith("calendar-")) {
      if (!interaction.edit.sessionId) return true
      await startEditWorkflow(workflow, key, {
        chatId: String(chatId),
        telegramMessageId: input.messageId ?? 0,
        requestText: interaction.text ?? "",
        ...(setupOrigin ? { setupOrigin } : {}),
        edit: {
          sessionId: interaction.edit.sessionId,
          userId: String(userId),
          text: interaction.text,
          openPrompt: interaction.kind === INTERACTION_KIND.CALENDAR_EDIT && !interaction.text,
        },
      })
    } else {
      await startEditWorkflow(workflow, key, {
        chatId: String(chatId),
        telegramMessageId: input.messageId ?? 0,
        requestText: "",
        invokedAtMs: Date.now(),
        edit: {
          planInstanceId: interaction.workflowId,
          userId: String(userId),
          feedback: {
            interactionKind: interaction.text ? INTERACTION_KIND.MEAL_FEEDBACK_REPLY : interaction.kind,
            text: interaction.text,
            version: interaction.version,
            messageId: input.messageId,
            source: "telegram-reply",
          },
        },
      })
    }
    return true
  }
  const interactionText =
    interaction.text ??
    (interaction.kind === INTERACTION_KIND.APPROVE
      ? "__approve__"
      : interaction.kind === INTERACTION_KIND.REVISE
        ? "__revise__"
        : `__${interaction.kind}__`)
  try {
    const instance = await workflow.get(interaction.workflowId)
    await instance.sendEvent({
      type: interaction.pendingInviteDelivery ? calendarInviteEventType(interaction.version) : "telegram-reply",
      payload: {
        userId,
        text: interactionText,
        interactionId: interaction.interactionId,
        interactionVersion: interaction.version,
        interactionKind: interaction.kind,
        telegramUpdateId: interaction.telegramUpdateId,
        ...(interaction.kind.startsWith("calendar-invite-") ? { inputKind } : {}),
        ...(setupOrigin !== undefined ? { setupOrigin } : {}),
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      },
    })
    if (interaction.pendingInviteDelivery)
      await router.acknowledgeInvite(interaction.interactionId, interaction.telegramUpdateId)
  } catch (error) {
    if (interaction.pendingInviteDelivery)
      throw new CalendarInviteDeliveryError("Calendar decision delivery unavailable")
    throw error
  }
  logRuntime(env, {
    workflow: interaction.workflowId,
    interactionId: interaction.interactionId,
    event: "telegram-interaction-route",
    outcome: "succeeded",
    details: {
      inputKind,
      interactionKind: interaction.kind,
      workflowType: interaction.kind.startsWith("calendar-")
        ? "calendar"
        : interaction.kind.startsWith("meal-")
          ? "meal"
          : "linkedin",
    },
  })
  return true
}

/**
 * Level-3 fallthrough (§6): unaddressed plain text starts a separate edit run
 * for the active saved plan. Expired weeks receive an ended-plan notice.
 */
async function dispatchMealFallthrough(
  env: Env,
  msg: TelegramMessage,
  tg: ReturnType<typeof createTelegramClient>,
): Promise<boolean> {
  if (!env.MEAL_PLANNING_DB || !env.MEAL_PLANNING_WORKFLOW || !msg.text || !msg.from) return false
  const store = createMealPlanningStore(env.MEAL_PLANNING_DB)
  const pointer = await store.activePlanPointer(String(msg.chat.id))
  if (!pointer) return false
  if (await store.activePlanGeneration(String(msg.chat.id))) {
    await tg.sendMessage(msg.chat.id, MEAL_PLAN_GENERATING)
    return true
  }
  if (pointer.weekEnd > new Date().toISOString()) {
    try {
      const active = await store.activePlan(String(msg.chat.id))
      await startEditWorkflow(env.MEAL_PLANNING_WORKFLOW, `meal-text:${msg.chat.id}:${msg.message_id}`, {
        chatId: String(msg.chat.id),
        telegramMessageId: msg.message_id,
        requestText: "",
        invokedAtMs: Date.now(),
        edit: {
          planInstanceId: pointer.instanceId,
          userId: String(msg.from.id),
          feedback: {
            text: msg.text,
            messageId: msg.message_id,
            version: active?.plan.currentVersion,
            interactionKind: INTERACTION_KIND.MEAL_FEEDBACK_SUBMISSION,
            source: "telegram-text",
          },
        },
      })
    } catch {
      logRuntime(env, {
        workflow: pointer.instanceId,
        event: "telegram-meal-fallthrough",
        outcome: "failed",
        failureCategory: "workflow-unreachable",
      })
      await tg.sendMessage(msg.chat.id, MEAL_PLAN_ENDED)
      return true
    }
    logRuntime(env, {
      workflow: pointer.instanceId,
      event: "telegram-meal-fallthrough",
      outcome: "succeeded",
    })
    return true
  }
  await tg.sendMessage(msg.chat.id, MEAL_PLAN_ENDED)
  return true
}
