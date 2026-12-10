import { createIdeaIngest } from "../core/idea-ingest"
import type { Env } from "../core/types"
import { requireUserProfile } from "../core/user-profile"
import { createProfileNotionClient } from "../integrations/notion"
import { createIdeaManager } from "../linkedin/ideas/manager"

const MS_PER_DAY = 86_400_000
const DEFAULT_POSTING_CADENCE_DAYS = 7

/** Checks posting cadence and starts a workflow if enough time has passed since the last publish. */
export async function handleCadenceCron(env: Env): Promise<{
  started: boolean
  ideaId?: string
  workflowInstanceId?: string
}> {
  const profile = await requireUserProfile(env)
  const manager = createIdeaManager(await createProfileNotionClient(env))
  const ingest = createIdeaIngest(env)

  const awaiting = await manager.getIdeasByStatuses(["awaiting-feedback", "awaiting-feedback-expired"])
  if (awaiting.length > 0) return { started: false }

  const latestFinalized = await manager.getLatestFinalizedTimestamp()
  const cadenceDays = Number(env.POSTING_CADENCE_DAYS) || DEFAULT_POSTING_CADENCE_DAYS
  const cutoff = Date.now() - cadenceDays * MS_PER_DAY
  if (latestFinalized > cutoff) return { started: false }

  // RSS ideas remain raw until the author explicitly chooses one; cadence is
  // reserved for manually captured and Telegram-originated ideas.
  const idea = (await manager.getIdeasByStatuses(["raw"])).find((candidate) => candidate.source !== "substack")
  if (!idea) return { started: false }

  const result = await ingest.start({
    pageId: idea.pageId,
    ideaId: idea.id,
    source: idea.source,
    identity: profileIdentity(profile),
  })
  return { started: true, ideaId: idea.id, workflowInstanceId: result.workflowInstanceId }
}

/** Converts the verified deployment profile to the identity bound to scheduled runs. */
function profileIdentity(profile: Awaited<ReturnType<typeof requireUserProfile>>) {
  return { profileId: profile.id, telegramBotId: profile.telegramBotId, ownerTelegramId: profile.telegramUserId }
}
