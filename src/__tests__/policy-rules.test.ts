import { describe, expect, it } from "vitest"
import {
  adaptLegacyPolicy,
  customPolicySchema,
  freeFormRule,
  mergePolicyEdits,
  VARIETY_SEED_INSTRUCTION,
} from "../meal-planning/policy-rules"
import type { CustomPolicy } from "../meal-planning/types"

const seed: CustomPolicy = {
  id: "relevant-variety",
  label: "Variety",
  scope: "persistent",
  value: VARIETY_SEED_INSTRUCTION,
}

describe("typed policy settings", () => {
  it("maps only the exact persistent legacy seed and is idempotent", () => {
    const mapped = adaptLegacyPolicy(seed)
    expect(mapped.rules).toEqual([
      {
        id: "weekly-limit",
        type: "structured",
        evaluator: "weekly-dish-limit-v1",
        parameters: { maxAppearances: 2 },
        onFailure: "block",
        onUncertainty: "block",
      },
      freeFormRule("A dish may repeat within the plan only when it is marked as a favourite."),
    ])
    expect(adaptLegacyPolicy(mapped)).toEqual(mapped)
    for (const policy of [
      { ...seed, value: `${seed.value} ` },
      { ...seed, value: "Different instruction" },
      { ...seed, scope: "current_week" as const },
    ])
      expect(adaptLegacyPolicy(policy)).toEqual(policy)
  })

  it("preserves rules for old clients and replaces them for instruction edits", () => {
    const mapped = adaptLegacyPolicy(seed)
    expect(mergePolicyEdits([mapped], [{ ...seed, label: "New title" }])?.[0].rules).toEqual(mapped.rules)
    const edited = { ...seed, value: "Use more variety" }
    expect(mergePolicyEdits([mapped], [edited])?.[0].rules).toEqual([freeFormRule(edited.value)])
    const reordered = mapped.rules?.map((rule) => Object.fromEntries(Object.entries(rule).reverse()))
    expect(mergePolicyEdits([mapped], [{ ...edited, rules: reordered as typeof mapped.rules }])?.[0].rules).toEqual([
      freeFormRule(edited.value),
    ])
    expect(mergePolicyEdits([mapped], [{ ...edited, rules: [freeFormRule("conflicting")] }])).toBeNull()
    const replaced = mergePolicyEdits([mapped], [{ ...seed, rules: [freeFormRule(seed.value)] }])?.[0]
    expect(replaced && adaptLegacyPolicy(replaced).rules).toEqual([freeFormRule(seed.value)])
  })

  it("rejects unknown evaluators, invalid parameters, and duplicate rule IDs", () => {
    const mapped = adaptLegacyPolicy(seed)
    expect(customPolicySchema.safeParse(mapped).success).toBe(true)
    const limit = mapped.rules?.[0]
    expect(customPolicySchema.safeParse({ ...seed, rules: [{ ...limit, evaluator: "unknown" }] }).success).toBe(false)
    expect(
      customPolicySchema.safeParse({ ...seed, rules: [{ ...limit, parameters: { maxAppearances: 0 } }] }).success,
    ).toBe(false)
    expect(
      customPolicySchema.safeParse({ ...seed, rules: [{ ...limit, parameters: { maxAppearances: 2, extra: true } }] })
        .success,
    ).toBe(false)
    expect(customPolicySchema.safeParse({ ...seed, rules: [freeFormRule("one"), freeFormRule("two")] }).success).toBe(
      false,
    )
  })
})
