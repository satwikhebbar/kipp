import { describe, expect, it, vi } from "vitest"
import type { Env } from "../core/types"
import { logPolicyVerification, logProviderRequestEvent } from "../meal-planning/agent-workflow"

describe("meal-planning provider request log", () => {
  it("records only policy verification metadata and omits unavailable scores", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      const policy = {
        verdict: "contradicted",
        reason: "easy-buy",
        score: 0.02,
        choiceConfidence: 0.94,
        detail: "Private policy rationale and shopping list",
        day: "Mon",
        slot: "snack1",
        label: "Private policy label",
        policyId: "custom-policy-id",
      } as const
      logPolicyVerification({ LOG_LEVEL: "info" }, "wf-1", 2, 1, policy, "initial", 0)
      logPolicyVerification(
        { LOG_LEVEL: "info" },
        "wf-1",
        3,
        1,
        {
          verdict: "verifier-error",
          reason: "protocol-error",
        },
        "initial",
        1,
      )
      expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        {
          timestamp: expect.any(String),
          component: "kipp-runtime",
          workflow: "wf-1",
          event: "meal-planning-policy-verification",
          outcome: "succeeded",
          details: { verdict: "contradicted", reason: "easy-buy", occurrence: "initial" },
          metrics: { batch: 2, turn: 0, policyOrdinal: 1, score: 0.02, choiceConfidence: 0.94 },
        },
        {
          timestamp: expect.any(String),
          component: "kipp-runtime",
          workflow: "wf-1",
          event: "meal-planning-policy-verification",
          outcome: "failed",
          details: { verdict: "verifier-error", reason: "protocol-error", occurrence: "initial" },
          metrics: { batch: 3, turn: 1, policyOrdinal: 1 },
        },
      ])
      log.mockClear()
      logPolicyVerification({ LOG_LEVEL: undefined }, "wf-1", 1, 1, policy, "initial", 0)
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })

  it("surfaces protocol-failure diagnostics without attaching the provider payload", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      logProviderRequestEvent({ LOG_LEVEL: "info" } as Env, "wf-1", {
        phase: "failed",
        durationMs: 19_528,
        status: 200,
        failureCategory: "malformed-tool-arguments",
        finishReason: "length",
        choicesCount: 1,
        toolCallNames: ["evaluate_meal_plan"],
        argumentsCharacters: 36_111,
        argumentsParseReason: "truncated-json",
      })
      const line = JSON.parse(String(log.mock.calls[0]?.[0]))
      expect(line).toMatchObject({
        event: "meal-planning-provider-request",
        outcome: "failed",
        failureCategory: "malformed-tool-arguments",
        details: {
          phase: "failed",
          status: 200,
          finishReason: "length",
          argumentsParseReason: "truncated-json",
          toolCallNames: "evaluate_meal_plan",
        },
        metrics: { choicesCount: 1, argumentsCharacters: 36_111 },
      })
      expect(log).toHaveBeenCalledTimes(1)
    } finally {
      log.mockRestore()
    }
  })

  it("omits absent diagnostics and stays silent below info level", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      logProviderRequestEvent({ LOG_LEVEL: "info" } as Env, "wf-1", { phase: "dispatched", durationMs: 0 })
      const line = JSON.parse(String(log.mock.calls[0]?.[0]))
      expect(line).toMatchObject({ outcome: "started", details: { phase: "dispatched" } })
      expect(line.details).not.toHaveProperty("finishReason")

      log.mockClear()
      logProviderRequestEvent({ LOG_LEVEL: undefined } as Env, "wf-1", { phase: "dispatched", durationMs: 0 })
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })
})
