import { describe, expect, it, vi } from "vitest"
import {
  createEasyBuyClassifier,
  DEFAULT_ORDINARY_EASY_BUY_THRESHOLD,
  type PersistentPolicyCheck,
} from "../meal-planning/easy-buy-classifier"
import { findProhibitedEasyBuys } from "../meal-planning/easy-buys"
import type { DecisionAnswer, DecisionsClient } from "../providers/openrouter-decisions"

function decisionsReturning(probabilities: number[], seen: string[][] = []): DecisionsClient {
  return {
    async decide({ questions }) {
      const ids = Object.keys(questions)
      seen.push(ids)
      const answers: Record<string, DecisionAnswer> = {}
      ids.forEach((id, index) => {
        answers[id] =
          questions[id].type === "choice"
            ? { type: "choice", choice: "no_specific_evidence" }
            : { type: "noul", noul: probabilities[index] ?? 0 }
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

function classifyPolicies(
  answers: (questions: Parameters<DecisionsClient["decide"]>[0]["questions"]) => Record<string, DecisionAnswer>,
  ...policies: PersistentPolicyCheck[]
) {
  const fixture = decisionsReturning([])
  const decide = vi.fn<DecisionsClient["decide"]>().mockImplementation(async (request) => ({
    ...(await fixture.decide(request)),
    answers: answers(request.questions),
  }))
  return createEasyBuyClassifier({ decide }).classify([], [], policies)
}

describe("persistent policy classifier", () => {
  const check: PersistentPolicyCheck = {
    policyId: "snack-policy",
    label: "Quick snacks",
    value: "School snacks should usually be dry, quick to pack, and not cooked that morning.",
    outcome: "satisfied",
    rationale: "No snacks are cooked that morning.",
    easyBuys: [],
    weeklyInventory: { items: [], notes: [] },
    priorWeekPlanCells: [],
    planCells: [
      {
        day: "Mon",
        slot: "snack1",
        dish: "crackers",
        ingredients: ["tomatoes"],
        cookMinutes: 8,
        priorNightPrep: false,
        morningCookingSlot: true,
        packedSlot: true,
      },
    ],
  }

  it.each([
    "satisfied",
    "trade-off",
  ] as const)("supports a grounded %s claim at the positive threshold", async (outcome) => {
    const result = await classifyPolicies(
      () => ({
        persistent_policy_0: { type: "noul", noul: DEFAULT_ORDINARY_EASY_BUY_THRESHOLD },
      }),
      {
        ...check,
        outcome,
        rationale:
          outcome === "trade-off"
            ? "Monday's snack is an exception and needs eight minutes of cooking."
            : "Most snacks are prepared ahead.",
      },
    )
    expect(result.policyOutcomes).toMatchObject([{ verdict: "supported", score: DEFAULT_ORDINARY_EASY_BUY_THRESHOLD }])
  })

  it.each([
    [
      1 - DEFAULT_ORDINARY_EASY_BUY_THRESHOLD,
      "planned morning cooking",
      "contradicted",
      "morning-cooking",
      "Mon",
      "8 minutes",
    ],
    [0.55, "dry when packed", "uncertain", "dryness-unknown", "Mon", "dry when packed"],
    [0.99, "dry when packed", "uncertain", "dryness-unknown", "Mon", "dry when packed"],
    [0.01, "dry when packed", "uncertain", "dryness-unknown", "Mon", "dry when packed"],
    [0.55, "planned morning cooking", "uncertain", "ambiguous-score", undefined, "could not identify evidence"],
    [0.01, "invented", "uncertain", "missing-evidence-choice", undefined, "could not identify evidence"],
    [0.01, "no_specific_evidence", "uncertain", "missing-evidence-choice", undefined, "could not identify evidence"],
  ] as const)("maps score %s and choice %s to %s", async (score, option, verdict, reason, day, detail) => {
    const result = await classifyPolicies((questions) => {
      const question = questions.persistent_policy_evidence_0
      if (question.type !== "choice") throw new Error("Expected an evidence choice")
      const choice =
        Object.keys(question.criteria).find((id) => String(question.criteria[id]).includes(option)) ?? option
      return {
        persistent_policy_0: { type: "noul", noul: score },
        persistent_policy_evidence_0: { type: "choice", choice, confidence: 0.9 },
      }
    }, check)
    const [policy] = result.policyOutcomes
    expect(policy).toMatchObject({
      verdict,
      reason,
      score,
      choiceConfidence: 0.9,
      detail: expect.stringContaining(detail),
    })
    if (day) expect(policy).toMatchObject({ day, slot: "snack1" })
    else {
      expect(policy).not.toHaveProperty("day")
      expect(policy).not.toHaveProperty("slot")
    }
  })

  it("offers recorded non-dry packing as a fact without offering a dryness gap", async () => {
    const result = await classifyPolicies(
      (questions) => {
        const question = questions.persistent_policy_evidence_0
        if (question.type !== "choice") throw new Error("Expected an evidence choice")
        expect(Object.values(question.criteria)).not.toContainEqual(
          expect.stringContaining("whether Mon snack1 is dry"),
        )
        const fact = Object.entries(question.criteria).find(([, detail]) =>
          String(detail).includes("recorded as non-dry"),
        )
        expect(fact).toBeDefined()
        return {
          persistent_policy_0: { type: "noul", noul: 0.01 },
          persistent_policy_evidence_0: { type: "choice", choice: fact?.[0] ?? "" },
        }
      },
      { ...check, planCells: check.planCells.map((cell) => ({ ...cell, packedFood: { suitable: true, dry: false } })) },
    )
    expect(result.policyOutcomes).toMatchObject([
      { verdict: "contradicted", reason: "packed-food-not-dry", day: "Mon", slot: "snack1" },
    ])
  })

  it.each([
    [undefined, "missing-primary-answer"],
    [{ type: "noul", noul: Number.NaN }, "invalid-primary-answer"],
    [{ type: "noul", noul: 1.01 }, "invalid-primary-answer"],
    [{ type: "choice", choice: "supported" }, "invalid-primary-answer"],
  ] as const)("records an unusable primary answer %j as a verifier error", async (answer, reason) => {
    const result = await classifyPolicies(
      () => ({
        ...(answer ? { persistent_policy_0: answer } : {}),
        persistent_policy_evidence_0: { type: "choice", choice: "no_specific_evidence", confidence: -1 },
      }),
      check,
    )
    const [policy] = result.policyOutcomes
    expect(policy).toMatchObject({ verdict: "verifier-error", reason })
    expect(policy).not.toHaveProperty("score")
    expect(policy).not.toHaveProperty("choiceConfidence")
    expect(result.usage.inputTokens).toBe(10)
  })

  it("rejects evidence IDs from another policy and offers purchase facts only for final easy buys", async () => {
    const result = await classifyPolicies(
      (questions) => {
        const first = questions.persistent_policy_evidence_0
        const second = questions.persistent_policy_evidence_1
        if (first.type !== "choice" || second.type !== "choice") throw new Error("Expected policy evidence choices")
        expect(Object.values(first.criteria)).not.toContainEqual(expect.stringContaining("tomatoes as an easy buy"))
        const tomato = Object.keys(second.criteria).find((id) =>
          String(second.criteria[id]).includes("tomatoes as an easy buy"),
        )
        expect(tomato).toBeDefined()
        return {
          persistent_policy_0: { type: "noul", noul: 0.01 },
          persistent_policy_evidence_0: { type: "choice", choice: tomato ?? "" },
          persistent_policy_1: { type: "noul", noul: 0.01 },
          persistent_policy_evidence_1: { type: "choice", choice: tomato ?? "" },
        }
      },
      check,
      { ...check, policyId: "tomato-policy", value: "Do not buy tomatoes.", easyBuys: ["tomatoes"] },
    )
    expect(result.policyOutcomes).toMatchObject([
      { verdict: "uncertain", reason: "missing-evidence-choice" },
      { verdict: "contradicted", reason: "easy-buy", detail: expect.stringContaining("tomatoes as an easy buy") },
    ])
    for (const outcome of result.policyOutcomes) {
      expect(outcome).not.toHaveProperty("day")
      expect(outcome).not.toHaveProperty("slot")
    }
  })
})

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
      if (answer.choice === "contradicted")
        expect(result.policyOutcomes[0].reason).toBe(
          verdict === "contradicted" ? "claim-contradicted" : "ambiguous-score",
        )
      expect(result.typedPolicyResults).toMatchObject([{ policyId: "variety", ruleId: "default", verdict }])
      expect(result.policyOutcomes[0].verdict).toBe(
        answer.choice === "supported" && !("probabilities" in answer) ? "verifier-error" : verdict,
      )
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

  it("judges a trade-off against the current policy and the recorded outcome", async () => {
    const fruitTradeOff = {
      easyBuys: [],
      priorWeekPlanCells: [],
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
    expect(supportedTradeOff.policyOutcomes).toMatchObject([{ verdict: "supported" }])
    expect(capturedCriteria).toMatchObject({
      true: expect.stringContaining("A trade-off need not fully satisfy the policy"),
      false: expect.stringContaining("No actual shortfall or compromise against this policy is shown"),
    })
    acceptTradeOff = false
    const unsupportedTradeOff = await classifier.classify([], [], [fruitTradeOff])
    expect(unsupportedTradeOff.policyOutcomes).toMatchObject([
      { policyId: "fruit-target", verdict: "uncertain", reason: "missing-evidence-choice" },
    ])
    expect(capturedCriteria).toMatchObject({
      false: expect.stringContaining(
        "Do not reject a truthful trade-off merely because the plan does not fully satisfy the policy",
      ),
    })
  })

  it("batches feedback satisfaction with item, packed-meal, and policy checks", async () => {
    let capturedQuestions: Record<string, { type: string; instructions: unknown }> | undefined
    let capturedState: unknown
    const decisions: DecisionsClient = {
      async decide({ questions, state }) {
        capturedQuestions = questions
        capturedState = state
        return {
          id: "gen-dec",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: Object.fromEntries(
            Object.entries(questions).map(([id, question]) => [
              id,
              question.type === "choice"
                ? { type: "choice", choice: "no_specific_evidence" }
                : { type: "noul", noul: id === "feedback_0" ? 0.01 : 0.99 },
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
      "persistent_policy_evidence_0",
      "feedback_0",
    ])
    expect(capturedQuestions?.feedback_0?.instructions).toMatchObject({
      feedback: feedback.text,
      scope: feedback.scope,
      beforeAfter: feedback.changes,
    })
    expect(capturedState).toMatchObject({
      policyEvidence: { persistent_policy_0: { weeklyInventory: policy.weeklyInventory } },
    })
    expect(capturedQuestions?.persistent_policy_0?.instructions).toContain("policyEvidence.persistent_policy_0")
    expect(capturedQuestions?.persistent_policy_evidence_0?.instructions).toContain(
      "policyEvidence.persistent_policy_0",
    )
    expect(result.policyOutcomes).toMatchObject([{ verdict: "supported" }])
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
