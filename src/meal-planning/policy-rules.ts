import { z } from "zod"
import type { CustomPolicy, PolicyRule } from "./types"

export const VARIETY_SEED_INSTRUCTION =
  "Repeat a dish at most twice in the plan, and only when it is marked as a favourite."

const MAX_APPEARANCES = 100
const MAX_RULE_TEXT = 1_000
const MAX_POLICY_LABEL = 120
const MAX_RULES = 20

const safeId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
const action = z.enum(["block", "warn"])
const text = (max: number) => z.string().trim().min(1).max(max)

export const policyRuleSchema = z.discriminatedUnion("type", [
  z
    .object({
      id: safeId,
      type: z.literal("structured"),
      evaluator: z.literal("weekly-dish-limit-v1"),
      parameters: z.object({ maxAppearances: z.number().int().positive().max(MAX_APPEARANCES) }).strict(),
      onFailure: action,
      onUncertainty: action,
    })
    .strict(),
  z
    .object({
      id: safeId,
      type: z.literal("free-form"),
      instruction: text(MAX_RULE_TEXT),
      onFailure: action,
      onUncertainty: action,
      onTradeOff: action,
    })
    .strict(),
])

const reservedIds = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "toLocaleString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
])

export const customPolicySchema = z
  .object({
    id: safeId.refine((id) => !reservedIds.has(id), "policy ID is reserved"),
    label: text(MAX_POLICY_LABEL),
    scope: z.enum(["persistent", "current_week"]),
    value: z.string().refine((value) => value.trim().length > 0 && value.trim().length <= MAX_RULE_TEXT),
    rules: z
      .array(policyRuleSchema)
      .min(1)
      .max(MAX_RULES)
      .refine((rules) => new Set(rules.map((rule) => rule.id)).size === rules.length, "rule IDs must be unique")
      .optional(),
  })
  .strict()

/** Turn an edited instruction into an explicit free-form rule. */
export function freeFormRule(instruction: string): PolicyRule {
  return {
    id: "default",
    type: "free-form",
    instruction,
    onFailure: "block",
    onUncertainty: "block",
    onTradeOff: "warn",
  }
}

/** Map only the unchanged original seed; explicit rules always take precedence. */
export function adaptLegacyPolicy(policy: CustomPolicy): CustomPolicy {
  if (
    policy.rules !== undefined ||
    policy.id !== "relevant-variety" ||
    policy.scope !== "persistent" ||
    policy.value !== VARIETY_SEED_INSTRUCTION
  )
    return policy
  return {
    ...policy,
    rules: [
      {
        id: "weekly-limit",
        type: "structured",
        evaluator: "weekly-dish-limit-v1",
        parameters: { maxAppearances: 2 },
        onFailure: "block",
        onUncertainty: "block",
      },
      freeFormRule("A dish may repeat within the plan only when it is marked as a favourite."),
    ],
  }
}

/** Stable internal identity for a free-form claim. */
export function policyClaimKey(policyId: string, ruleId?: string): string {
  return !ruleId || (policyId === "relevant-variety" && ruleId === "default") ? policyId : `${policyId}/${ruleId}`
}

/** Apply text replacement semantics against the version used by the save. */
export function mergePolicyEdits(current: CustomPolicy[], requested: CustomPolicy[]): CustomPolicy[] | null {
  const existing = new Map(current.map((policy) => [policy.id, adaptLegacyPolicy(policy)]))
  const result: CustomPolicy[] = []
  for (const policy of requested) {
    const previous = existing.get(policy.id)
    if (!previous) {
      result.push({ ...policy, value: policy.value.trim() })
    } else if (policy.value.trim() !== previous.value.trim()) {
      if (policy.rules !== undefined) {
        const requestedRules = z.array(policyRuleSchema).safeParse(policy.rules)
        const previousRules = z.array(policyRuleSchema).safeParse(previous.rules)
        if (
          !requestedRules.success ||
          !previousRules.success ||
          JSON.stringify(requestedRules.data) !== JSON.stringify(previousRules.data)
        )
          return null
      }
      const value = policy.value.trim()
      result.push({ ...policy, value, rules: [freeFormRule(value)] })
    } else {
      result.push({
        ...policy,
        value: previous.value,
        ...(policy.rules === undefined && previous.rules !== undefined ? { rules: previous.rules } : {}),
      })
    }
  }
  return result
}
