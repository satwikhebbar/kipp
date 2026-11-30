import { describe, expect, it, vi } from "vitest"
import { createEasyBuyClassifier, DEFAULT_ORDINARY_EASY_BUY_THRESHOLD } from "../meal-planning/easy-buy-classifier"
import { findProhibitedEasyBuys } from "../meal-planning/easy-buys"
import type { DecisionAnswer, DecisionsClient } from "../providers/openrouter-decisions"

function decisionsReturning(probabilities: number[], seen: string[][] = []): DecisionsClient {
  return {
    async decide({ questions }) {
      const ids = Object.keys(questions)
      seen.push(ids)
      const answers: Record<string, DecisionAnswer> = {}
      ids.forEach((id, index) => {
        answers[id] = { type: "noul", noul: probabilities[index] ?? 0 }
      })
      return {
        id: "gen-dec",
        model: "openai/gpt-6-luna-decisions",
        provider: "OpenAI",
        answers,
        usage: { inputTokens: 10, outputTokens: 0, costUsd: 0.0005 },
      }
    },
  }
}

describe("deterministic easy-buy token matching", () => {
  it("matches prohibited stems only as whole words", () => {
    expect(findProhibitedEasyBuys(["seedless grapes"])).toEqual([])
    expect(findProhibitedEasyBuys(["mixed seeds", "paneer"])).toEqual(["mixed seeds", "paneer"])
  })

  it("allows plain and roasted peanuts while still rejecting other nuts", () => {
    expect(findProhibitedEasyBuys(["peanut", "peanuts", "roasted peanuts", "almonds", "cashews"])).toEqual([
      "almonds",
      "cashews",
    ])
  })
})

describe("easy-buy classifier", () => {
  it.each([
    [{ type: "choice", choice: "supported", probabilities: { supported: 0.95 } }, "supported"],
    [{ type: "choice", choice: "contradicted", probabilities: { contradicted: 0.95 } }, "contradicted"],
    [{ type: "choice", choice: "uncertain", probabilities: { uncertain: 0.99 } }, "uncertain"],
    [{ type: "choice", choice: "contradicted", probabilities: { contradicted: 0.55 } }, "uncertain"],
    [{ type: "choice", choice: "supported" }, "uncertain"],
  ] as const)("classifies typed claims with affirmative evidence: %s", async (answer, verdict) => {
    for (const outcome of ["needs-clarification", "satisfied", "trade-off"] as const) {
      const questionsSeen: unknown[] = []
      const decisions: DecisionsClient = {
        async decide({ questions }) {
          questionsSeen.push(questions)
          return {
            id: "id",
            model: "model",
            provider: "provider",
            answers: { persistent_policy_0: answer },
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          }
        },
      }
      const result = await createEasyBuyClassifier(decisions).classify(
        [],
        [],
        [
          {
            policyId: "variety",
            ruleId: "default",
            label: "Variety",
            value: "Only repeat favourites",
            outcome,
            rationale: "unsure",
            easyBuys: [],
            weeklyInventory: { items: [], notes: [] },
            priorWeekPlanCells: [],
            planCells: [],
            favouriteMarkers: { paratha: false },
          },
        ],
      )
      expect(result.typedPolicyResults).toMatchObject([{ policyId: "variety", ruleId: "default", verdict }])
      expect(questionsSeen[0]).toMatchObject({
        persistent_policy_0: {
          type: "choice",
          criteria: { supported: expect.any(String), contradicted: expect.any(String), uncertain: expect.any(String) },
          instructions: { favouriteMarkers: { paratha: false }, recordedOutcome: outcome },
        },
      })
    }
  })

  it("accepts plain and roasted peanuts without an uncertain semantic decision", async () => {
    const decisions = decisionsReturning([])
    const spy = vi.spyOn(decisions, "decide")
    const result = await createEasyBuyClassifier(decisions).classify(["peanuts", "plain peanuts", "roasted peanut"])
    expect(result.nonOrdinaryEasyBuys).toEqual([])
    expect(spy).not.toHaveBeenCalled()
  })

  it("still classifies peanut products", async () => {
    const decisions = decisionsReturning([0.1])
    const result = await createEasyBuyClassifier(decisions).classify(["peanut butter"])
    expect(result.nonOrdinaryEasyBuys.map((entry) => entry.item)).toEqual(["peanut butter"])
  })

  it("defaults the ordinary threshold to 0.8", () => {
    expect(DEFAULT_ORDINARY_EASY_BUY_THRESHOLD).toBe(0.8)
  })

  it("batch-classifies every unresolved easy buy in one request", async () => {
    const seen: string[][] = []
    const classifier = createEasyBuyClassifier(decisionsReturning([0.97, 0.05, 0.9], seen))
    const result = await classifier.classify(["carrot", "dried apricots", "spinach"])
    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual(["easy_buy_0", "easy_buy_1", "easy_buy_2"])
    expect(result.nonOrdinaryEasyBuys.map((entry) => entry.item)).toEqual(["dried apricots"])
    expect(result.unsuitablePackedMeals).toEqual([])
    expect(result.unverifiedPackedMeals).toEqual([])
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 0, costUsd: 0.0005 })
  })

  it("does not spend a question on an item the deterministic list already rejects", async () => {
    const seen: string[][] = []
    const classifier = createEasyBuyClassifier(decisionsReturning([0.95], seen))
    const result = await classifier.classify(["dates", "carrot"])
    expect(seen[0]).toEqual(["easy_buy_0"])
    expect(result.nonOrdinaryEasyBuys).toEqual([])
  })

  it("rejects both the prohibited and the uncertain probability band", async () => {
    const classifier = createEasyBuyClassifier(decisionsReturning([0.8, 0.79, 0.2, 0.5]))
    const result = await classifier.classify(["ordinary", "unsure", "banned", "coinflip"])
    expect(result.nonOrdinaryEasyBuys.map((entry) => entry.item)).toEqual(["unsure", "banned", "coinflip"])
  })

  it("treats a missing or non-noul answer as an uncertain rejection, not an ordinary item", async () => {
    const withAnswers = (answers: Record<string, DecisionAnswer>): DecisionsClient => ({
      async decide() {
        return {
          id: "gen-dec",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers,
          usage: { inputTokens: 3, outputTokens: 0, costUsd: 0.001 },
        }
      },
    })
    const missing = createEasyBuyClassifier(withAnswers({}))
    expect((await missing.classify(["carrot"])).nonOrdinaryEasyBuys.map((entry) => entry.item)).toEqual(["carrot"])
    const wrongType = createEasyBuyClassifier(withAnswers({ easy_buy_0: { type: "choice", choice: "ordinary" } }))
    expect((await wrongType.classify(["spinach"])).nonOrdinaryEasyBuys.map((entry) => entry.item)).toEqual(["spinach"])
  })

  it("honors a caller threshold override", async () => {
    const classifier = createEasyBuyClassifier(decisionsReturning([0.7]), { threshold: 0.6 })
    const result = await classifier.classify(["curd"])
    expect(result.nonOrdinaryEasyBuys).toEqual([])
  })

  it("batch-classifies packed meals with easy buys and separates fail from uncertain", async () => {
    const seen: string[][] = []
    const classifier = createEasyBuyClassifier(decisionsReturning([0.99, 0.55, 0.1], seen))
    const result = await classifier.classify(
      ["carrot"],
      [
        { day: "Mon", slot: "snack1", dish: "banana", ingredients: ["banana"], drySlot: true },
        { day: "Mon", slot: "school-lunch", dish: "wet curry", ingredients: ["rice", "curry"], drySlot: false },
      ],
    )
    expect(seen).toEqual([["easy_buy_0", "packed_meal_0", "packed_meal_1"]])
    expect(result.unsuitablePackedMeals).toMatchObject([{ dish: "wet curry", slot: "school-lunch" }])
    expect(result.unverifiedPackedMeals).toMatchObject([{ dish: "banana", slot: "snack1" }])
  })

  it("marks missing and malformed packed-meal answers as unverified", async () => {
    const decisions: DecisionsClient = {
      async decide() {
        return {
          id: "gen-dec",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: { packed_meal_1: { type: "noul", noul: Number.NaN } },
          usage: { inputTokens: 3, outputTokens: 0, costUsd: 0.001 },
        }
      },
    }
    const result = await createEasyBuyClassifier(decisions).classify(
      [],
      [
        { day: "Mon", slot: "snack1", dish: "missing answer", ingredients: [], drySlot: true },
        { day: "Tue", slot: "snack1", dish: "malformed answer", ingredients: [], drySlot: true },
      ],
    )
    expect(result.unverifiedPackedMeals.map((meal) => meal.dish)).toEqual(["missing answer", "malformed answer"])
  })

  it("asks about ordinary lunchbox travel, independent eating, and preparation needs", async () => {
    let instructions = ""
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        instructions = Object.values(questions)
          .filter((question) => question.type === "noul")
          .map((question) => JSON.stringify(question.instructions))
          .join(" ")
        return {
          id: "gen-dec",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: { packed_meal_0: { type: "noul", noul: 0.99 } },
          usage: { inputTokens: 3, outputTokens: 0, costUsd: 0.001 },
        }
      },
    }
    await createEasyBuyClassifier(decisions).classify(
      [],
      [{ day: "Mon", slot: "snack1", dish: "fruit", ingredients: ["banana"], drySlot: true }],
    )
    expect(instructions).toContain("ordinary school lunchbox")
    expect(instructions).toContain("independently edible by hand or ordinary spoon")
    expect(instructions).toContain("no reheating, cooking, assembly, or special equipment")
    expect(instructions).toContain("dry and spill-resistant")
  })

  it("distinguishes supported from unsupported persistent-policy outcomes", async () => {
    const check = {
      policyId: "snack-policy",
      label: "Dry snacks",
      value: "Every school snack is dry.",
      outcome: "satisfied" as const,
      rationale: "The snack cells use dry, portable meals.",
      easyBuys: ["banana"],
      weeklyInventory: {
        items: [{ name: "carrots", status: "unavailable" as const, quantityNote: "out this week" }],
        notes: [],
      },
      priorWeekPlanCells: [],
      planCells: [
        {
          day: "Mon",
          slot: "snack1",
          dish: "banana",
          ingredients: ["banana"],
          cookMinutes: 0,
          priorNightPrep: false,
        },
        {
          day: "Mon",
          slot: "school-lunch",
          dish: "rice",
          ingredients: ["rice"],
          cookMinutes: 15,
          priorNightPrep: true,
        },
      ],
    }
    const supported = await createEasyBuyClassifier(decisionsReturning([0.99])).classify([], [], [check])
    expect(supported.unsupportedPolicyOutcomes).toEqual([])
    expect(supported.unverifiedPolicyOutcomes).toEqual([])

    const unsupported = await createEasyBuyClassifier(decisionsReturning([0.01])).classify([], [], [check])
    expect(unsupported.unsupportedPolicyOutcomes).toEqual([
      {
        policyId: "snack-policy",
        label: "Dry snacks",
        detail: 'outcome "satisfied" for persistent policy "Dry snacks" is not supported by the hydrated plan',
      },
    ])

    const uncertain = await createEasyBuyClassifier(decisionsReturning([0.55])).classify([], [], [check])
    expect(uncertain.unsupportedPolicyOutcomes).toEqual([])
    expect(uncertain.unverifiedPolicyOutcomes).toMatchObject([{ policyId: "snack-policy", label: "Dry snacks" }])

    const fruitTradeOff = {
      ...check,
      policyId: "fruit-target",
      label: "Fruit target",
      value: "Pack fruit in exactly three snacks each week.",
      outcome: "trade-off" as const,
      rationale: "Two fruit snacks are planned because apples are unavailable this week.",
      weeklyInventory: {
        items: [{ name: "apples", status: "unavailable" as const, quantityNote: "none available" }],
        notes: [],
      },
      planCells: [
        {
          day: "Mon",
          slot: "snack1",
          dish: "banana",
          ingredients: ["banana"],
          cookMinutes: 0,
          priorNightPrep: false,
        },
        {
          day: "Tue",
          slot: "snack1",
          dish: "orange",
          ingredients: ["orange"],
          cookMinutes: 0,
          priorNightPrep: false,
        },
      ],
    }
    let acceptTradeOff = true
    let capturedCriteria: unknown
    const tradeOffDecisions: DecisionsClient = {
      async decide({ questions }) {
        const question = questions.persistent_policy_0
        capturedCriteria = question?.type === "noul" ? question.criteria : undefined
        return {
          id: "gen-trade-off",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: {
            persistent_policy_0: { type: "noul", noul: acceptTradeOff ? 0.99 : 0.01 },
          },
          usage: { inputTokens: 5, outputTokens: 2, costUsd: 0 },
        }
      },
    }
    const classifier = createEasyBuyClassifier(tradeOffDecisions)
    const supportedTradeOff = await classifier.classify([], [], [fruitTradeOff])
    expect(supportedTradeOff.unsupportedPolicyOutcomes).toEqual([])
    expect(supportedTradeOff.unverifiedPolicyOutcomes).toEqual([])
    expect(capturedCriteria).toMatchObject({
      true: expect.stringContaining("A trade-off need not fully satisfy the policy"),
      false: expect.stringContaining("No actual shortfall or compromise against this policy is shown"),
    })
    acceptTradeOff = false
    const unsupportedTradeOff = await classifier.classify([], [], [fruitTradeOff])
    expect(unsupportedTradeOff.unsupportedPolicyOutcomes).toMatchObject([{ policyId: "fruit-target" }])
    expect(capturedCriteria).toMatchObject({
      false: expect.stringContaining(
        "Do not reject a truthful trade-off merely because the plan does not fully satisfy the policy",
      ),
    })
  })

  it("batches feedback satisfaction with item, packed-meal, and policy checks", async () => {
    let capturedQuestions: Record<string, { type: string; instructions: unknown }> | undefined
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        capturedQuestions = questions
        return {
          id: "gen-dec",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              { type: "noul" as const, noul: id === "feedback_0" ? 0.01 : 0.99 },
            ]),
          ),
          usage: { inputTokens: 17, outputTokens: 3, costUsd: 0.004 },
        }
      },
    }
    const feedback = {
      feedbackId: "tg-request",
      text: "No paneer in Wednesday home lunch",
      scope: { day: "Wed", slot: "home-lunch" },
      changes: [
        {
          day: "Wed",
          slot: "home-lunch",
          before: { dish: "paratha", ingredients: ["rice"], cookMinutes: 20, priorNightPrep: false },
          after: {
            dish: "paneer paratha",
            ingredients: ["wheat flour", "paneer"],
            cookMinutes: 20,
            priorNightPrep: false,
          },
        },
      ],
      citedOutcomes: [],
      weeklyInventory: { items: [{ name: "paneer", status: "unavailable" as const }], notes: [] },
      easyBuys: [],
      reviewedEasyBuys: [],
      addedEasyBuys: [],
      removedEasyBuys: [],
      hasReferenceCells: true,
      hasCandidateCells: true,
    }
    const policy = {
      policyId: "policy-1",
      label: "Dry snacks",
      value: "Every snack is dry.",
      outcome: "satisfied" as const,
      rationale: "Snacks are dry.",
      easyBuys: [],
      weeklyInventory: {
        items: [{ name: "carrots", status: "unavailable" as const }],
        notes: ["No carrots available"],
      },
      priorWeekPlanCells: [],
      planCells: [],
    }
    const result = await createEasyBuyClassifier(decisions).classify(
      ["carrot"],
      [{ day: "Mon", slot: "snack1", dish: "banana", ingredients: ["banana"], drySlot: true }],
      [policy],
      [feedback],
    )

    expect(Object.keys(capturedQuestions ?? {})).toEqual([
      "easy_buy_0",
      "packed_meal_0",
      "persistent_policy_0",
      "feedback_0",
    ])
    expect(capturedQuestions?.feedback_0?.instructions).toMatchObject({
      feedback: feedback.text,
      scope: feedback.scope,
      beforeAfter: feedback.changes,
    })
    expect(capturedQuestions?.persistent_policy_0?.instructions).toMatchObject({
      weeklyInventory: policy.weeklyInventory,
    })
    expect(result.unaddressedFeedback).toEqual([
      {
        feedbackId: feedback.feedbackId,
        detail: 'authoritative feedback "tg-request" is not satisfied by the after-plan evidence in its scope',
      },
    ])
    expect(result.usage).toEqual({ inputTokens: 17, outputTokens: 3, costUsd: 0.004 })

    const uncertain = await createEasyBuyClassifier(decisionsReturning([0.55])).classify([], [], [], [feedback])
    expect(uncertain.unverifiedFeedback).toMatchObject([{ feedbackId: feedback.feedbackId }])
  })

  it("skips the model entirely when no item is unresolved", async () => {
    const decisions = decisionsReturning([])
    const spy = vi.spyOn(decisions, "decide")
    const classifier = createEasyBuyClassifier(decisions)
    const result = await classifier.classify(["dates"])
    expect(spy).not.toHaveBeenCalled()
    expect(result.nonOrdinaryEasyBuys).toEqual([])
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 })
  })
})
