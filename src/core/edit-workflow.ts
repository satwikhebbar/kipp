const HEX_RADIX = 16
const HEX_BYTE_LENGTH = 2

/** Makes a stable workflow ID for one action in a given namespace. */
export async function deterministicWorkflowId(namespace: string, key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(HEX_RADIX).padStart(HEX_BYTE_LENGTH, "0"),
  ).join("")
  return `${namespace}-${hash}`
}

/** Creates a deterministic run, or confirms the existing instance after a lost create response. */
export async function startDeterministicWorkflow(workflow: Workflow, id: string, params: unknown) {
  try {
    await workflow.create({ id, params })
    return "queued" as const
  } catch (error) {
    // Only an existing run establishes successful delivery. Other failures must retry.
    try {
      const status = await (await workflow.get(id)).status()
      if (status.status === "unknown") throw error
      return status.status
    } catch {
      throw error
    }
  }
}

/** Starts one deterministic edit run, including safe retries of a lost create response. */
export async function startEditWorkflow(workflow: Workflow, key: string, params: unknown): Promise<string> {
  const id = await deterministicWorkflowId("edit", key)
  await startDeterministicWorkflow(workflow, id, params)
  return id
}
