import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  createEvaluateMealPlanTool,
  mealPlanEvaluationSchema,
  mealPlanSelectionCandidateFromWire,
  mealPlanSelectionCandidateToWire,
  mealPlanSelectionPatchToWire,
} from "../agent/meal-planning"
import {
  compareEvaluations,
  MEAL_PLANNING_AGENT_PROMPT,
  runMealPlanningAgentSession,
} from "../agent/meal-planning-session"
import { loadScenarios } from "../meal-planning/corpus/load"
import { createEasyBuyClassifier } from "../meal-planning/easy-buy-classifier"
import { evaluateMealPlan, evaluateMealPlanSelectionPatch } from "../meal-planning/evaluation"
import { hydrateMealPlan } from "../meal-planning/hydration"
import { mealSessionReferences, resolveMealSessionReferences } from "../meal-planning/session-references"
import type {
  MealCell,
  MealDefinition,
  MealGrid,
  MealPlanCandidate,
  MealPlanContext,
  MealPlanSelectionCandidate,
  NewMealSelection,
} from "../meal-planning/types"
import type { ToolProviderClient } from "../providers"
import { strictToolDeclaration } from "../providers/llm"
import {
  createOpenRouterDecisionsClient,
  type DecisionAnswer,
  type DecisionState,
  type DecisionsClient,
} from "../providers/openrouter-decisions"

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const SLOT_COOK: Record<string, number> = { breakfast: 15, snack1: 0, snack2: 0, "school-lunch": 20, "home-lunch": 20 }

function fixtureIngredients(dish: string, slot: string): string[] {
  if (dish === "paratha") return slot === "school-lunch" || slot === "home-lunch" ? ["rice"] : ["wheat flour"]
  if (dish === "rice and beans") return ["rice", "beans"]
  if (dish === "paneer paratha") return ["wheat flour", "paneer"]
  if (dish === "banana") return ["banana"]
  return ["rice"]
}

function fixtureDefinition(
  dish: string,
  slot: string,
  items = fixtureIngredients(dish, slot),
  cookMinutes = SLOT_COOK[slot],
): MealDefinition {
  return {
    id: `fixture_${dish.replaceAll(" ", "_")}_${slot}`,
    name: dish,
    principalIngredients: items,
    vegetarian: true,
    suitableSlots: [slot],
    packedFood: { suitable: true, dry: true },
    typicalCookMinutes: cookMinutes,
    priorNightPrep: "none",
    requiredIngredients: items,
    optionalIngredients: [],
    status: "established",
  }
}

const FIXTURE_DEFINITIONS = [
  "paratha",
  "poha",
  "banana",
  "rice and beans",
  "paneer paratha",
  "khichdi",
  "idli",
].flatMap((dish) => Object.keys(SLOT_COOK).map((slot) => fixtureDefinition(dish, slot)))

function selectionCandidate(candidate: MealPlanCandidate): MealPlanSelectionCandidate {
  return {
    ...candidate,
    grid: Object.fromEntries(
      Object.entries(candidate.grid).map(([day, slots]) => [
        day,
        Object.fromEntries(
          Object.entries(slots).map(([slot, cell]) => [
            slot,
            { mealDefinitionId: `fixture_${cell.dish.replaceAll(" ", "_")}_${slot}` },
          ]),
        ),
      ]),
    ),
  }
}

function contextWithCandidateDefinitions(context: MealPlanContext, candidate: MealPlanCandidate): MealPlanContext {
  const definitions = new Map<string, MealDefinition>()
  for (const slots of Object.values(candidate.grid)) {
    for (const [slot, cell] of Object.entries(slots)) {
      const id = `fixture_${cell.dish.replaceAll(" ", "_")}_${slot}`
      if (!definitions.has(id)) {
        definitions.set(id, {
          id,
          name: cell.dish,
          principalIngredients: cell.items,
          vegetarian: true,
          suitableSlots: [slot],
          packedFood: { suitable: true, dry: true },
          typicalCookMinutes: cell.cookMinutes,
          priorNightPrep: cell.priorNightPrep ? "required" : "none",
          requiredIngredients: cell.items,
          optionalIngredients: [],
          status: "established",
        })
      }
    }
  }
  return { ...context, profile: { ...context.profile, mealDefinitions: [...definitions.values()] } }
}

function cell(dish: string, items: string[], slot: string): MealCell {
  return { dish, vegetarian: true, items, cookMinutes: SLOT_COOK[slot], priorNightPrep: false }
}

function gridWith(day: string, slot: string, override: MealCell): MealGrid {
  const grid: MealGrid = {}
  for (const d of DAYS) {
    grid[d] = {}
    for (const s of Object.keys(SLOT_COOK)) {
      grid[d][s] = cell("paratha", s === "school-lunch" || s === "home-lunch" ? ["rice"] : ["wheat flour"], s)
    }
  }
  grid[day][slot] = override
  return grid
}

function passingCandidate(): MealPlanCandidate {
  return {
    grid: gridWith("Mon", "breakfast", cell("paratha", ["wheat flour"], "breakfast")),
    easyBuys: [],
    policyOutcomes: {},
  }
}

function failingCandidate(): MealPlanCandidate {
  return {
    grid: gridWith("Mon", "breakfast", cell("biryani", ["rice"], "breakfast")),
    easyBuys: [],
    policyOutcomes: {},
  }
}

function context(overrides: Partial<MealPlanContext> = {}): MealPlanContext {
  return {
    schedule: {
      days: DAYS,
      slots: [
        { id: "breakfast", name: "Breakfast", packed: false, dry: false, maxCookMinutes: null },
        { id: "snack1", name: "Snack 1", packed: true, dry: true, maxCookMinutes: 0 },
        { id: "snack2", name: "Snack 2", packed: true, dry: true, maxCookMinutes: 0 },
        { id: "school-lunch", name: "School lunch", packed: true, dry: false, maxCookMinutes: null },
        { id: "home-lunch", name: "Home lunch", packed: false, dry: false, maxCookMinutes: null },
      ],
    },
    profile: {
      dietaryExclusions: [],
      dishRepertoire: ["paratha"],
      mealDefinitions: FIXTURE_DEFINITIONS,
      foodPreferences: { favourites: ["paratha"], avoid: [] },
      allowNewFoods: false,
      sensoryGuidelines: [],
      morningCookingBudgetMinutes: 40,
      priorNightPrepAllowed: false,
      pantryBaseline: ["wheat flour", "rice"],
    },
    customPolicies: [],
    weeklyInventory: { items: [], notes: [] },
    weeklyExceptions: { items: [] },
    request: { kind: "initial_plan", text: "plan the week" },
    ...overrides,
  }
}

function providerWith(...responses: Awaited<ReturnType<ToolProviderClient["generate"]>>[]): ToolProviderClient {
  return { generate: vi.fn().mockImplementation(async () => responses.shift()) }
}

function call(id: string, name: string, input: unknown) {
  return { id, name, input }
}

function evaluateResponse(candidate: unknown) {
  return evaluateSelectionResponse(selectionCandidate(candidate as MealPlanCandidate))
}

function evaluateSelectionResponse(selection: MealPlanSelectionCandidate) {
  return {
    toolCalls: [call("evaluate", "evaluate_meal_plan", mealPlanSelectionCandidateToWire(selection))],
    usage: { inputTokens: 0, outputTokens: 0 },
  }
}

const newPackedSnack: NewMealSelection = {
  proposedMeal: {
    name: "Cucumber sandwich",
    principalIngredients: ["bread", "cucumber"],
    ingredients: ["bread", "cucumber"],
    vegetarian: true,
    suitableSlots: ["snack2"],
    packedFood: { suitable: true, dry: true },
    cookMinutes: 0,
    priorNightPrep: "none",
  },
}

function toastPackingFixture() {
  const toast = {
    ...fixtureDefinition("Toast with Chocolate Syrup", "snack1", ["bread", "chocolate syrup"]),
    optionalIngredients: ["cucumber"],
  }
  const crackers = fixtureDefinition("Plain crackers", "snack2", ["crackers"])
  const ctx = context()
  ctx.schedule = { days: ["Mon"], slots: ctx.schedule.slots.filter(({ id }) => id === "snack1" || id === "snack2") }
  ctx.profile = {
    ...ctx.profile,
    allowNewFoods: true,
    pantryBaseline: ["Bread", "chocolate syrup", "crackers", "cucumber", "maple syrup"],
    mealDefinitions: [toast, crackers],
  }
  const candidate: MealPlanSelectionCandidate = {
    grid: { Mon: { snack1: { mealDefinitionId: "M1" }, snack2: { mealDefinitionId: "M2" } } },
    easyBuys: [],
    policyOutcomes: {},
  }
  return { ctx, candidate, toast }
}

function packingDecisions(packedScore = 0.99) {
  const evidence: unknown[] = []
  const client: DecisionsClient = {
    async decide({ questions }) {
      return {
        id: "gen",
        model: "decisions",
        provider: "OpenAI",
        answers: Object.fromEntries(
          Object.entries(questions).map(([id, question]) => {
            const packed = id.startsWith("packed_meal_")
            if (packed && question.type === "noul") evidence.push(question.instructions)
            return [id, { type: "noul" as const, noul: packed ? packedScore : 0.99 }]
          }),
        ),
        usage: { inputTokens: 1, outputTokens: 0, costUsd: 0 },
      }
    },
  }
  return { client, evidence }
}

function evaluatePatchResponse(patch: unknown) {
  return {
    toolCalls: [
      call("evaluate", "evaluate_meal_plan", mealPlanSelectionPatchToWire(patch as MealPlanSelectionCandidate)),
    ],
    usage: { inputTokens: 0, outputTokens: 0 },
  }
}

function proposeResponse(input: unknown) {
  return { toolCalls: [call("propose", "propose_plan", input)], usage: { inputTokens: 0, outputTokens: 0 } }
}

function proposePatchResponse(patch: unknown) {
  return {
    toolCalls: [
      call("propose", "propose_plan", { candidate: mealPlanSelectionPatchToWire(patch as MealPlanSelectionCandidate) }),
    ],
    usage: { inputTokens: 0, outputTokens: 0 },
  }
}

function clarifyResponse(input: unknown) {
  return { toolCalls: [call("clarify", "needs_clarification", input)], usage: { inputTokens: 0, outputTokens: 0 } }
}

function updateWeekContextResponse(input: unknown) {
  return {
    toolCalls: [call("update-context", "update_week_context", input)],
    usage: { inputTokens: 0, outputTokens: 0 },
  }
}

function proposeInput(candidate: unknown, feedbackItems?: unknown) {
  return {
    candidate: mealPlanSelectionCandidateToWire(selectionCandidate(candidate as MealPlanCandidate)),
    ...(feedbackItems ? { feedbackItems } : {}),
  }
}

function policyDecisionAnswers(
  questions: Parameters<DecisionsClient["decide"]>[0]["questions"],
  score: number | undefined,
  evidenceText?: string,
): Record<string, DecisionAnswer> {
  const answers: Record<string, DecisionAnswer> = {}
  for (const [id, question] of Object.entries(questions)) {
    if (question.type === "choice") {
      const selection =
        evidenceText === undefined
          ? undefined
          : Object.entries(question.criteria).find(([, description]) => String(description).includes(evidenceText))
      if (evidenceText !== undefined) expect(selection).toBeDefined()
      answers[id] = { type: "choice", choice: selection?.[0] ?? "no_specific_evidence", confidence: 0.91 }
    } else if (id === "persistent_policy_0") {
      if (score !== undefined) answers[id] = { type: "noul", noul: score }
    } else {
      answers[id] = { type: "noul", noul: 0.99 }
    }
  }
  return answers
}

function policyDecisions(score: number, evidenceText?: string): DecisionsClient {
  return {
    decide: vi.fn<DecisionsClient["decide"]>().mockImplementation(async ({ questions }) => ({
      id: "gen",
      model: "decisions",
      provider: "OpenAI",
      answers: policyDecisionAnswers(questions, score, evidenceText),
      usage: { inputTokens: 5, outputTokens: 0, costUsd: 0.002 },
    })),
  }
}

function firstPolicyEvidence(state: DecisionState) {
  if (typeof state !== "object" || !("policyEvidence" in state)) throw new Error("Missing policy evidence")
  return (
    state.policyEvidence as Record<
      string,
      {
        planCells: { day: string; slot: string; priorNightPrep: boolean; packedFood?: { dry: boolean } }[]
        priorWeekPlanCells: { day: string; slot: string; dish: string }[]
      }
    >
  ).persistent_policy_0
}

function feedbackDecisions(options: { failFirst?: boolean } = {}): { client: DecisionsClient; calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    client: {
      async decide({ questions }) {
        calls += 1
        if (options.failFirst && calls === 1) throw new Error("Decisions endpoint unavailable")
        const question = questions.feedback_0
        const instructions = question?.type === "noul" ? question.instructions : undefined
        const changes =
          instructions && typeof instructions !== "string"
            ? (instructions.beforeAfter as { after: { ingredients: string[] } | null }[])
            : []
        const requestStillViolated = changes.some(({ after }) => after?.ingredients.includes("paneer"))
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              { type: "noul" as const, noul: id === "feedback_0" && requestStillViolated ? 0.01 : 0.99 },
            ]),
          ),
          usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.005 },
        }
      },
    },
  }
}

function noPaneerRevision() {
  const base = passingCandidate()
  const candidate = structuredClone(base)
  candidate.grid.Wed["home-lunch"] = cell("paneer paratha", ["wheat flour", "paneer"], "home-lunch")
  const feedback = {
    id: "tg-no-paneer",
    text: "No paneer in Wednesday home lunch",
    target: { kind: "cell" as const, day: "Wed", slot: "home-lunch" },
    scope: { day: "Wed", slot: "home-lunch" },
  }
  const ctx = contextWithCandidateDefinitions(
    context({
      request: { kind: "revision", text: feedback.text },
      feedbackItems: [feedback],
      recentPlan: base.grid,
      feedbackReferencePlan: base.grid,
      profile: { ...context().profile, pantryBaseline: ["wheat flour", "rice", "paneer"] },
    }),
    candidate,
  )
  return { base, candidate, feedback, context: ctx }
}

describe("evaluation comparisons", () => {
  it("retains long identifiers, prioritizes failure coordinates, and trims by byte size", () => {
    const prefix = "x".repeat(50)
    const firstId = `${prefix}a`
    const secondId = `${prefix}b`
    const failedSlot = `${"z".repeat(63)}f`
    const original = passingCandidate()
    original.grid = { Mon: {} }
    for (let index = 0; index < 9; index++) {
      original.grid.Mon[`slot-${index}`] = cell("a".repeat(60), ["rice"], "breakfast")
    }
    original.grid.Mon[failedSlot] = cell("a".repeat(60), ["rice"], "breakfast")
    original.policyOutcomes = {
      [firstId]: { outcome: "satisfied", rationale: "old" },
      [secondId]: { outcome: "satisfied", rationale: "old" },
    }
    const changed = structuredClone(original)
    for (const meal of Object.values(changed.grid.Mon)) meal.dish = "b".repeat(60)
    changed.policyOutcomes[firstId].rationale = "new"
    changed.policyOutcomes[secondId].rationale = "new"
    const evaluation = {
      pass: false,
      failures: [{ code: "slot_unsuitable" as const, day: "Mon", slot: failedSlot, detail: "failed" }],
      measurements: {
        morningCookByDay: {},
        morningCookMax: 0,
        priorNightPrepByDay: {},
        priorNightPrepMax: 0,
        dishRepeatCount: 0,
        dishRepeats: [],
        inventoryUsed: [],
        easyBuyCount: 0,
      },
    }
    const selection = (candidate: MealPlanCandidate) => ({
      candidate,
      evaluation,
      failures: [],
      catalogApprovedPackedCells: new Set<string>(),
      packedFoodByCell: new Map(),
      provisionalMealDefinitions: [],
    })
    const result = compareEvaluations(selection(original), selection(changed))
    expect(result).toMatchObject({
      changedCells: 10,
      changedPolicies: 2,
      cells: expect.arrayContaining([expect.objectContaining({ slot: failedSlot })]),
      truncated: true,
    })
    if (!result || !("cells" in result)) throw new Error("missing comparison")
    expect(result.cells[0].slot).toBe(failedSlot)
    expect(result.cells.length).toBeLessThan(8)
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(1200)
    changed.grid = structuredClone(original.grid)
    const small = compareEvaluations(selection(original), selection(changed))
    expect(small).toMatchObject({ policies: [{ policyId: firstId }, { policyId: secondId }] })
    changed.grid.Mon[firstId] = cell("one", ["rice"], "breakfast")
    changed.grid.Mon[secondId] = cell("two", ["rice"], "breakfast")
    expect(compareEvaluations(selection(original), selection(changed))).toMatchObject({
      cells: expect.arrayContaining([
        expect.objectContaining({ slot: firstId }),
        expect.objectContaining({ slot: secondId }),
      ]),
    })
  })

  it("compares revision patches against the same active plan", () => {
    const base = passingCandidate()
    const ctx = context({ request: { kind: "revision", text: "revise" }, recentPlan: base.grid })
    const first = evaluateMealPlanSelectionPatch(
      { grid: { Mon: { breakfast: { mealDefinitionId: "fixture_poha_breakfast" } } } },
      base,
      ctx,
    )
    const second = evaluateMealPlanSelectionPatch(
      { grid: { Tue: { breakfast: { mealDefinitionId: "fixture_idli_breakfast" } } } },
      base,
      ctx,
    )
    expect(compareEvaluations(first, second)).toMatchObject({
      changedCells: 2,
      cells: expect.arrayContaining([
        expect.objectContaining({ day: "Mon", slot: "breakfast", before: "poha", after: "paratha" }),
        expect.objectContaining({ day: "Tue", slot: "breakfast", before: "paratha", after: "idli" }),
      ]),
    })
  })

  it("bounds broad changes and reports packing evidence and policy rationale changes", () => {
    const candidate = passingCandidate()
    const next = structuredClone(candidate)
    for (const slots of Object.values(next.grid)) {
      for (const meal of Object.values(slots)) meal.dish = "a different meal"
    }
    next.policyOutcomes.example = { outcome: "satisfied", rationale: "new" }
    const evaluation = {
      pass: false,
      failures: [],
      measurements: {
        morningCookByDay: {},
        morningCookMax: 0,
        priorNightPrepByDay: {},
        priorNightPrepMax: 0,
        dishRepeatCount: 0,
        dishRepeats: [],
        inventoryUsed: [],
        easyBuyCount: 0,
      },
    }
    const selection = (plan: MealPlanCandidate, packed: string[] = []) => ({
      candidate: plan,
      evaluation,
      failures: [],
      catalogApprovedPackedCells: new Set(packed),
      packedFoodByCell: new Map(),
      provisionalMealDefinitions: [],
    })
    const broad = compareEvaluations(selection(candidate), selection(next))
    expect(broad).toMatchObject({ changedCells: 30, changedPolicies: 1, truncated: true })
    expect(new TextEncoder().encode(JSON.stringify(broad)).length).toBeLessThanOrEqual(1200)
    const same = structuredClone(candidate)
    same.policyOutcomes.example = { outcome: "satisfied", rationale: "old" }
    const revised = structuredClone(same)
    revised.policyOutcomes.example.rationale = "new"
    expect(compareEvaluations(selection(same), selection(revised, ["Mon\u0000snack1"]))).toMatchObject({
      changedCells: 1,
      changedPolicies: 1,
      cells: [{ day: "Mon", slot: "snack1", fields: ["packingEvidence"] }],
      policies: [{ policyId: "example", change: "rationale" }],
    })
  })
})

describe("bounded meal-planning agent session", () => {
  it("compares each hydrated evaluation with the latest candidate after a hydration failure", async () => {
    const first = passingCandidate()
    const changed = structuredClone(first)
    changed.grid.Mon.breakfast = cell("poha", ["rice"], "breakfast")
    const invalid = selectionCandidate(changed)
    invalid.grid.Mon.breakfast = { mealDefinitionId: "missing" }
    const provider = providerWith(
      evaluateResponse(first),
      evaluateSelectionResponse(invalid),
      evaluateResponse(changed),
      evaluateResponse(first),
      clarifyResponse({
        message: "What cooking capacity is available?",
        reasonCodes: ["morning_capacity_exceeded"],
        interaction: { kind: "reply" },
      }),
    )
    const ctx = context()
    ctx.profile.morningCookingBudgetMinutes = 0
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: ctx })
    const outputs = result.messages.filter(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(outputs).toHaveLength(4)
    expect(outputs[0]).toMatchObject({ output: { ok: true, output: { pass: false } } })
    expect(outputs[0]).not.toMatchObject({ output: { output: { comparison: expect.anything() } } })
    expect(outputs[1]).toMatchObject({ output: { output: { comparison: { status: "unavailable" } } } })
    expect(outputs[2]).toMatchObject({
      output: {
        output: {
          comparison: { changedCells: 1, cells: [{ day: "Mon", slot: "breakfast", before: "paratha", after: "poha" }] },
        },
      },
    })
    expect(outputs[3]).toMatchObject({
      output: { output: { comparison: { changedCells: 1, cells: [{ before: "poha", after: "paratha" }] } } },
    })
  })

  it("repairs a focused failure after rejected and identical calls, detecting a new whole-day failure", async () => {
    const base = passingCandidate()
    const incomplete = selectionCandidate(base)
    delete incomplete.grid.Mon.breakfast
    const excessive = structuredClone(incomplete)
    excessive.grid.Mon.breakfast = { mealDefinitionId: "fixture_slow_breakfast" }
    const repaired = selectionCandidate(base)
    const ctx = context()
    ctx.profile.mealDefinitions = [
      ...(ctx.profile.mealDefinitions ?? []),
      fixtureDefinition("slow", "breakfast", ["rice"], 30),
    ]
    const provider = providerWith(
      evaluateSelectionResponse(incomplete),
      { toolCalls: [call("bad", "evaluate_meal_plan", {})], usage: { inputTokens: 0, outputTokens: 0 } },
      evaluateSelectionResponse(incomplete),
      evaluateSelectionResponse(excessive),
      evaluateSelectionResponse(repaired),
      proposeResponse({ candidate: mealPlanSelectionCandidateToWire(repaired) }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: ctx })
    const outputs = result.messages.filter(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(outputs).toHaveLength(5)
    expect(outputs[0]).toMatchObject({
      output: {
        output: {
          failures: expect.arrayContaining([
            expect.objectContaining({ code: "missing_slot", day: "Mon", slot: "breakfast" }),
          ]),
        },
      },
    })
    expect(outputs[1]).toMatchObject({ output: { ok: false, category: "invalid-input" } })
    expect(outputs[2]).toMatchObject({ output: { output: { comparison: { changedCells: 0, changedPolicies: 0 } } } })
    expect(outputs[3]).toMatchObject({
      output: {
        output: {
          failures: expect.arrayContaining([
            expect.objectContaining({ code: "morning_capacity_exceeded", day: "Mon" }),
          ]),
          comparison: { changedCells: 1 },
        },
      },
    })
    expect(outputs[4]).toMatchObject({
      output: {
        output: {
          pass: true,
          comparison: { changedCells: 1, cells: [expect.objectContaining({ before: "slow", after: "paratha" })] },
        },
      },
    })
    expect(result.terminal).toMatchObject({ kind: "propose_plan", evaluation: { pass: true } })
  })

  it("compares revision tool calls with inherited policies and semantic failures", async () => {
    const base = passingCandidate()
    const policy = {
      id: "snack-policy",
      label: "Quick snacks",
      scope: "persistent" as const,
      value: "Snacks should be quick.",
    }
    base.policyOutcomes[policy.id] = { outcome: "satisfied", rationale: "original" }
    const ctx = context({
      request: { kind: "revision", text: "revise" },
      recentPlan: base.grid,
      customPolicies: [policy],
      revisionRepairableCells: [
        { day: "Mon", slotId: "breakfast" },
        { day: "Tue", slotId: "breakfast" },
      ],
    })
    const references = mealSessionReferences(ctx).byId
    const poha = references.get("fixture_poha_breakfast")
    const idli = references.get("fixture_idli_breakfast")
    if (!poha || !idli) throw new Error("missing references")
    const first = { grid: { Mon: { breakfast: { mealDefinitionId: poha } } } }
    const second = {
      grid: { Tue: { breakfast: { mealDefinitionId: idli } } },
      policyOutcomes: { [policy.id]: { outcome: "satisfied" as const, rationale: "revised" } },
    }
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        return {
          id: "gen",
          model: "decisions",
          provider: "OpenAI",
          answers: policyDecisionAnswers(questions, 0.01, "how long Mon snack1 takes to pack"),
          usage: { inputTokens: 1, outputTokens: 0, costUsd: 0 },
        }
      },
    }
    const provider = providerWith(
      evaluatePatchResponse(first),
      evaluatePatchResponse(second),
      clarifyResponse({
        message: "Please clarify the snack policy.",
        reasonCodes: ["persistent_policy_outcome_unverified"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "revise" }], {
      context: ctx,
      revisionBaseCandidate: base,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })
    const outputs = result.messages.filter(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(outputs).toHaveLength(2)
    expect(outputs[0]).toMatchObject({
      output: {
        output: {
          failures: expect.arrayContaining([expect.objectContaining({ code: "persistent_policy_outcome_unverified" })]),
        },
      },
    })
    expect(outputs[1]).toMatchObject({
      output: {
        output: {
          failures: expect.arrayContaining([expect.objectContaining({ code: "persistent_policy_outcome_unverified" })]),
          comparison: {
            changedCells: 2,
            changedPolicies: 1,
            cells: expect.arrayContaining([
              expect.objectContaining({ day: "Mon", slot: "breakfast", before: "poha", after: "paratha" }),
              expect.objectContaining({ day: "Tue", slot: "breakfast", before: "paratha", after: "idli" }),
            ]),
            policies: [{ policyId: policy.id, change: "rationale" }],
          },
        },
      },
    })
    expect(result.terminal?.kind).toBe("needs_clarification")
  })

  it("resolves stable short references for evaluation and proposal across provider turns", async () => {
    const candidate = passingCandidate()
    const ctx = contextWithCandidateDefinitions(context(), candidate)
    const refs = mealSessionReferences(ctx)
    const selection = selectionCandidate(candidate)
    for (const slots of Object.values(selection.grid))
      for (const entry of Object.values(slots))
        if ("mealDefinitionId" in entry) entry.mealDefinitionId = refs.byId.get(entry.mealDefinitionId) ?? "missing"
    const wire = mealPlanSelectionCandidateToWire(selection)
    const provider = providerWith(
      { toolCalls: [call("evaluate", "evaluate_meal_plan", wire)], usage: { inputTokens: 0, outputTokens: 0 } },
      proposeResponse({ candidate: wire }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: ctx })
    expect(result.terminal).toMatchObject({ kind: "propose_plan" })
    expect(mealSessionReferences(ctx).byId).toEqual(refs.byId)
    expect(selection.grid.Mon.breakfast).toMatchObject({ mealDefinitionId: expect.stringMatching(/^M\d+$/) })
  })

  it("resolves provisional revision references and rejects unknown or wrong-kind references", () => {
    const provisional = {
      ...fixtureDefinition("paniyaram", "snack1"),
      id: "long-provisional-id",
      status: "provisional" as const,
    }
    const ctx = { ...context(), provisionalMealDefinitions: [provisional] }
    const patch = {
      grid: {
        Sat: {
          snack1: { provisionalMealId: "P1" },
          snack2: { mealDefinitionId: "P1" },
          breakfast: { mealDefinitionId: "M9999" },
        },
      },
    }
    const resolved = resolveMealSessionReferences(patch, ctx)
    expect(resolved.grid.Sat.snack1.provisionalMealId).toBe("long-provisional-id")
    expect(resolved.grid.Sat.snack2.mealDefinitionId).toContain("unknown-session-reference")
    expect(resolved.grid.Sat.breakfast.mealDefinitionId).toContain("unknown-session-reference")
  })

  it("accepts propose_plan only when the candidate passes evaluation", async () => {
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse(proposeInput(passingCandidate())),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: context() })
    expect(result.completed).toBe(true)
    expect(result.terminal).toMatchObject({ kind: "propose_plan" })
    if (result.terminal?.kind === "propose_plan") expect(result.terminal.evaluation.pass).toBe(true)
  })

  it.each([0.002, null])("preserves classifier cost availability through a session (%s)", async (costUsd) => {
    const candidate: MealPlanCandidate = {
      ...passingCandidate(),
      grid: gridWith("Mon", "breakfast", cell("paratha", ["dried apricots"], "breakfast")),
    }
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        const answers = Object.fromEntries(
          Object.keys(questions).map((id) => [
            id,
            { type: "noul" as const, noul: id.startsWith("easy_buy_") ? 0.1 : 0.99 },
          ]),
        )
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers,
          usage: { inputTokens: 5, outputTokens: 0, costUsd },
        }
      },
    }
    const provider = providerWith(
      evaluateResponse(candidate),
      clarifyResponse({
        message: "Those are not ordinary groceries; which staples should I add?",
        reasonCodes: ["easy_buy_not_ordinary"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: contextWithCandidateDefinitions(context(), candidate),
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes: ["easy_buy_not_ordinary"] })
    expect(result.decisionUsage.costUsd).toBe(costUsd)
  })

  it("classifies a candidate's easy buys once across evaluate and propose", async () => {
    let decideCalls = 0
    let classifiedQuestions: string[] = []
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        decideCalls += 1
        classifiedQuestions = Object.keys(questions)
        const answers = Object.fromEntries(
          Object.keys(questions).map((id) => [id, { type: "noul" as const, noul: 0.99 }]),
        )
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers,
          usage: { inputTokens: 5, outputTokens: 0, costUsd: 0.002 },
        }
      },
    }
    const candidate: MealPlanCandidate = {
      ...passingCandidate(),
      grid: gridWith("Mon", "breakfast", cell("paratha", ["ghee"], "breakfast")),
    }
    const provider = providerWith(evaluateResponse(candidate), proposeResponse(proposeInput(candidate)))
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: contextWithCandidateDefinitions(context(), candidate),
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })
    expect(result.completed).toBe(true)
    expect(result.terminal).toMatchObject({ kind: "propose_plan" })
    expect(decideCalls).toBe(1)
    expect(classifiedQuestions).toContain("easy_buy_0")
    expect(classifiedQuestions.some((id) => id.startsWith("packed_meal_"))).toBe(false)
    expect(result.decisionUsage.costUsd).toBeCloseTo(0.002)
  })

  it("batches packed-meal checks with easy-buy questions and blocks an unsuitable packed meal", async () => {
    let classifiedQuestions: string[] = []
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        classifiedQuestions = Object.keys(questions)
        const answers = Object.fromEntries(
          classifiedQuestions.map((id) => [id, { type: "noul" as const, noul: id === "packed_meal_0" ? 0.01 : 0.99 }]),
        )
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers,
          usage: { inputTokens: 5, outputTokens: 0, costUsd: 0.002 },
        }
      },
    }
    const { ctx, candidate } = toastPackingFixture()
    ctx.profile.pantryBaseline = ctx.profile.pantryBaseline.filter((item) => item !== "Bread")
    candidate.grid.Mon.snack2 = newPackedSnack
    const provider = providerWith(
      evaluateSelectionResponse(candidate),
      clarifyResponse({
        message: "Please choose a different packed snack for Monday.",
        reasonCodes: ["packed_slot_semantically_unsuitable"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: ctx,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })
    expect(classifiedQuestions).toContain("packed_meal_0")
    expect(classifiedQuestions).toContain("easy_buy_0")
    expect(classifiedQuestions).not.toContain("packed_meal_1")
    expect(result.terminal).toMatchObject({
      kind: "needs_clarification",
      reasonCodes: ["packed_slot_semantically_unsuitable"],
    })
    expect(result.decisionUsage.costUsd).toBeCloseTo(0.002)
  })

  it("accepts the catalog toast in snack1 while classifying a fresh proposal in the same batch", async () => {
    const { ctx, candidate } = toastPackingFixture()
    candidate.grid.Mon.snack2 = newPackedSnack
    const { client, evidence } = packingDecisions()
    const provider = providerWith(
      evaluateSelectionResponse(candidate),
      proposeResponse({ candidate: mealPlanSelectionCandidateToWire(candidate) }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: ctx,
      easyBuyClassifier: createEasyBuyClassifier(client),
    })

    expect(result.terminal).toMatchObject({
      kind: "propose_plan",
      candidate: { grid: { Mon: { snack1: { dish: "Toast with Chocolate Syrup" } } } },
    })
    expect(evidence).toMatchObject([
      {
        day: "Mon",
        slot: "snack2",
        dish: "Cucumber sandwich",
        ingredients: ["Bread", "cucumber"],
        question: expect.stringContaining("This is a dry slot"),
      },
    ])
  })

  it.each([
    ["unsupported snack2", "slot_unsuitable"],
    ["not dry", "packed_slot_unsuitable"],
    ["past the half-day cook cap", "slot_unsuitable"],
    ["excluded ingredient", "hard_exclusion"],
  ] as const)("rejects catalog toast with %s before classification", async (restriction, code) => {
    const { ctx, candidate, toast } = toastPackingFixture()
    switch (restriction) {
      case "unsupported snack2":
        candidate.grid.Mon.snack2 = { mealDefinitionId: "M1" }
        break
      case "not dry":
        toast.packedFood = { suitable: true, dry: false }
        break
      case "past the half-day cook cap":
        ctx.schedule.halfDays = ["Mon"]
        ctx.schedule.slots[0].halfDayBehavior = { action: "quick", maxCookMinutes: 5 }
        toast.typicalCookMinutes = 6
        delete candidate.grid.Mon.snack2
        break
      case "excluded ingredient":
        ctx.profile.dietaryExclusions = ["chocolate syrup"]
        break
    }
    const decide = vi.fn<DecisionsClient["decide"]>()
    const provider = providerWith(
      evaluateSelectionResponse(candidate),
      clarifyResponse({
        message: "Please choose a different snack.",
        reasonCodes: [code],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: ctx,
      easyBuyClassifier: createEasyBuyClassifier({ decide }),
    })

    expect(decide).not.toHaveBeenCalled()
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes: [code] })
  })

  it.each([
    ["added ingredient", ["Bread", "chocolate syrup", "cucumber"], 0.01, "packed_slot_semantically_unsuitable"],
    ["applied alias", ["Bread", "maple syrup"], 0.5, "packed_slot_unverified"],
    ["added ingredient that passes packing", ["Bread", "chocolate syrup", "cucumber"], 0.99, undefined],
  ] as const)("classifies catalog toast with an %s", async (change, ingredients, score, code) => {
    const { ctx, candidate } = toastPackingFixture()
    ctx.schedule.slots = ctx.schedule.slots.map((slot) => (slot.id === "snack1" ? { ...slot, dry: false } : slot))
    ctx.customPolicies = [
      { id: "dry-snacks", label: "Dry snacks", scope: "persistent", value: "School snacks must be dry." },
    ]
    candidate.policyOutcomes["dry-snacks"] = { outcome: "satisfied", rationale: "Both snacks are dry." }
    if (change === "applied alias") {
      ctx.profile.pantryBaseline = ctx.profile.pantryBaseline.filter((item) => item !== "chocolate syrup")
      candidate.grid.Mon.snack1 = {
        mealDefinitionId: "M1",
        ingredientAliasesUsed: { "maple syrup": "chocolate syrup" },
      }
    } else {
      candidate.grid.Mon.snack1 = { mealDefinitionId: "M1", ingredientChoices: ["cucumber"] }
    }
    const { client, evidence } = packingDecisions(score)
    const decide = vi.fn<DecisionsClient["decide"]>().mockImplementation(async (input) => {
      const { planCells } = firstPolicyEvidence(input.state)
      const modifiedToast = planCells.find((cell) => cell.day === "Mon" && cell.slot === "snack1")
      expect(modifiedToast).toMatchObject({ ingredients })
      expect(modifiedToast).not.toHaveProperty("packedFood")
      expect(planCells.find((cell) => cell.day === "Mon" && cell.slot === "snack2")).toMatchObject({
        packedFood: { dry: true, suitable: true },
      })
      const response = await client.decide(input)
      const { persistent_policy_0, persistent_policy_evidence_0 } = policyDecisionAnswers(
        input.questions,
        0.55,
        "whether Mon snack1 is dry",
      )
      return {
        ...response,
        answers: { ...response.answers, persistent_policy_0, persistent_policy_evidence_0 },
      }
    })
    const reasonCodes = code ? [code, "persistent_policy_outcome_unverified"] : ["persistent_policy_outcome_unverified"]
    const provider = providerWith(
      evaluateSelectionResponse(candidate),
      clarifyResponse({
        message: "Please choose a different snack.",
        reasonCodes,
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: ctx,
      easyBuyClassifier: createEasyBuyClassifier({ decide }),
    })

    expect(evidence).toMatchObject([{ day: "Mon", slot: "snack1", dish: "Toast with Chocolate Syrup", ingredients }])
    const evaluation = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    if (evaluation?.role !== "tool") throw new Error("Missing evaluation")
    const evaluationText = JSON.stringify(evaluation.output)
    if (code) expect(evaluationText).toContain(code)
    else {
      expect(evaluationText).not.toContain("packed_slot_unverified")
      expect(evaluationText).not.toContain("packed_slot_semantically_unsuitable")
    }
    expect(evaluation).toMatchObject({
      output: {
        output: {
          failures: expect.arrayContaining([
            expect.objectContaining({
              code: "persistent_policy_outcome_unverified",
              day: "Mon",
              slot: "snack1",
              detail: expect.stringContaining("whether Mon snack1 is dry"),
            }),
          ]),
        },
      },
    })
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes })
  })

  it("withholds proposed and provisional packing facts from policy evidence", () => {
    const { ctx, candidate, toast } = toastPackingFixture()
    ctx.provisionalMealDefinitions = [{ ...toast, id: "provisional-toast", status: "provisional" }]
    const establishedSnack = ctx.profile.mealDefinitions?.[1]
    if (!establishedSnack) throw new Error("Missing established snack")
    const selections = [
      { proposedMeal: { ...newPackedSnack.proposedMeal, suitableSlots: ["snack1"] } },
      { provisionalMealId: "provisional-toast" },
    ]
    for (const selection of selections) {
      const result = hydrateMealPlan(
        {
          ...candidate,
          grid: { Mon: { snack1: selection, snack2: { mealDefinitionId: establishedSnack.id } } },
        },
        ctx,
      )
      expect(result.failures).toEqual([])
      const meal = result.candidate?.grid.Mon.snack1
      expect(meal).toBeDefined()
      expect(result.packedFoodByCell.has(meal as MealCell)).toBe(false)
      expect(result.packedFoodByCell.get(result.candidate?.grid.Mon.snack2 as MealCell)).toEqual({
        suitable: true,
        dry: true,
      })
    }
  })

  it("trusts a submitted revision replacement and classifies a retained packed cell", async () => {
    const { ctx } = toastPackingFixture()
    const base: MealPlanCandidate = {
      grid: {
        Mon: {
          snack1: cell("Plain crackers", ["crackers"], "snack1"),
          snack2: cell("Toast with Chocolate Syrup", ["Bread", "chocolate syrup"], "snack2"),
        },
      },
      easyBuys: [],
      policyOutcomes: {},
    }
    ctx.request = { kind: "revision", text: "Change Monday snack1 to toast." }
    ctx.recentPlan = base.grid
    ctx.profile.foodPreferences.favourites = ["Toast with Chocolate Syrup"]
    ctx.revisionRepairableCells = [{ day: "Mon", slotId: "snack1" }]
    const patch = {
      grid: {
        Mon: {
          snack1: { mealDefinitionId: "M1", ingredientAliasesUsed: { "maple syrup": "chocolate syrup" } },
        },
      },
    }
    const { client, evidence } = packingDecisions()
    const provider = providerWith(
      evaluatePatchResponse(patch),
      proposeResponse({ candidate: mealPlanSelectionPatchToWire(patch) }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: ctx,
      revisionBaseCandidate: base,
      easyBuyClassifier: createEasyBuyClassifier(client),
    })

    expect(evidence).toMatchObject([{ day: "Mon", slot: "snack2", dish: "Toast with Chocolate Syrup" }])
    expect(result.terminal).toMatchObject({
      kind: "propose_plan",
      candidate: { grid: { Mon: { snack1: { items: ["Bread", "chocolate syrup"] }, snack2: base.grid.Mon.snack2 } } },
    })
  })

  it("trusts catalog approval for established half-day quick snacks", async () => {
    const candidate = passingCandidate()
    delete candidate.grid.Sat.snack2
    delete candidate.grid.Sat["school-lunch"]
    candidate.grid.Sat.snack1 = { ...cell("Paniyaram", ["rice"], "snack1"), cookMinutes: 20 }
    const ctx = contextWithCandidateDefinitions(context(), candidate)
    ctx.schedule.halfDays = ["Sat"]
    const paniyaram = ctx.profile.mealDefinitions?.find((meal) => meal.name === "Paniyaram")
    if (!paniyaram) throw new Error("missing Paniyaram fixture")
    paniyaram.halfDaySnack = true
    paniyaram.suitableSlots = ["breakfast", "school-lunch"]
    const decide = vi.fn<DecisionsClient["decide"]>()
    const provider = providerWith(evaluateResponse(candidate), proposeResponse(proposeInput(candidate)))
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: ctx,
      easyBuyClassifier: createEasyBuyClassifier({ decide }),
    })
    expect(decide).not.toHaveBeenCalled()
    expect(result.terminal?.kind).toBe("propose_plan")
  })

  it.each([
    "missing-answer",
    "request-failure",
  ] as const)("blocks packed meals when the classifier is unavailable (%s)", async (failureMode) => {
    const decisions: DecisionsClient = {
      async decide() {
        if (failureMode === "request-failure") throw new Error("provider unavailable")
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: {},
          usage: { inputTokens: 1, outputTokens: 0, costUsd: 0.001 },
        }
      },
    }
    const { ctx, candidate } = toastPackingFixture()
    candidate.grid.Mon.snack2 = newPackedSnack
    const provider = providerWith(
      evaluateSelectionResponse(candidate),
      clarifyResponse({
        message: "I could not verify the packed meals. Please choose a different option.",
        reasonCodes: ["packed_slot_unverified"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: ctx,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes: ["packed_slot_unverified"] })
    expect(result.decisionUsage.inputTokens).toBe(failureMode === "missing-answer" ? 1 : 0)
  })

  it("truncates an overlong debug justification without rejecting the terminal proposal", async () => {
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse({ ...proposeInput(passingCandidate()), justification: "x".repeat(700) }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: context() })
    expect(result.completed).toBe(true)
    if (result.terminal?.kind === "propose_plan") expect(result.terminal.justification).toHaveLength(500)
  })

  it("rejects propose_plan when the candidate fails evaluation", async () => {
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse(proposeInput(failingCandidate())),
      clarifyResponse({
        message: "Biryani is not in the repertoire; keep a familiar dish?",
        reasonCodes: ["unknown_meal_definition"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: context() })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "propose_plan", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal?.kind).toBe("needs_clarification")
  })

  it("returns actionable alias feedback and rejects an invalid alias at proposal", async () => {
    const poha = fixtureDefinition("poha", "breakfast", ["flattened rice"])
    const ctx = context({
      profile: {
        ...context().profile,
        mealDefinitions: [...FIXTURE_DEFINITIONS.filter((item) => item.id !== poha.id), poha],
        pantryBaseline: ["wheat flour", "rice", "flattened rice (poha)"],
      },
    })
    const selection = selectionCandidate(passingCandidate())
    selection.grid.Mon.breakfast = { mealDefinitionId: poha.id, ingredientAliasesUsed: { poha: "flattened rice" } }
    const wire = mealPlanSelectionCandidateToWire(selection)
    const provider = providerWith(
      { toolCalls: [call("evaluate", "evaluate_meal_plan", wire)], usage: { inputTokens: 0, outputTokens: 0 } },
      evaluateResponse(passingCandidate()),
      proposeResponse({ candidate: wire }),
      clarifyResponse({
        message: "Please clarify the ingredient.",
        reasonCodes: ["invalid_ingredient_alias"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: ctx })
    const evaluation = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(JSON.stringify(evaluation)).toContain("flattened rice (poha)")
    expect(JSON.stringify(evaluation)).toContain("may be used in full")
    const proposal = result.messages.find((message) => message.role === "tool" && message.name === "propose_plan")
    expect(proposal).toMatchObject({
      output: { ok: false, rejectionCodes: expect.arrayContaining(["invalid_ingredient_alias"]) },
    })
  })

  it("identifies an exact duplicate alias source in wire input", () => {
    const wire = mealPlanSelectionCandidateToWire(selectionCandidate(passingCandidate()))
    const selection = wire.days
      .find((day) => day.day === "Mon")
      ?.cells.find((cell) => cell.slot === "breakfast")?.selection
    if (!selection) throw new Error("missing breakfast selection")
    selection.ingredientAliasesUsed = [
      { availableIngredient: "poha", definitionIngredient: "rice" },
      { availableIngredient: "poha", definitionIngredient: "wheat flour" },
    ]
    expect(() => mealPlanSelectionCandidateFromWire(wire, [])).toThrow('duplicate availableIngredient "poha"')
  })

  it.each([
    ["unsuitable", "packed_slot_semantically_unsuitable"],
    ["unverifiable", "packed_slot_unverified"],
  ] as const)("rechecks a packing question added at proposal for the same hydrated grid (%s)", async (outcome, expectedFailureCode) => {
    let decisionCalls = 0
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        decisionCalls += 1
        const answers = Object.fromEntries(
          Object.keys(questions)
            .filter((id) => !(decisionCalls === 2 && outcome === "unverifiable" && id === "packed_meal_0"))
            .map((id) => [
              id,
              {
                type: "noul" as const,
                noul: decisionCalls === 2 && outcome === "unsuitable" && id === "packed_meal_0" ? 0.01 : 0.99,
              },
            ]),
        )
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers,
          usage: { inputTokens: 5, outputTokens: 0, costUsd: 0.002 },
        }
      },
    }
    const { ctx, candidate, toast } = toastPackingFixture()
    ctx.profile.pantryBaseline = ctx.profile.pantryBaseline.filter((item) => item !== "Bread")
    ctx.provisionalMealDefinitions = [{ ...toast, id: "saved-provisional-toast", status: "provisional" }]
    const proposedCandidate = {
      ...candidate,
      grid: { Mon: { ...candidate.grid.Mon, snack1: { provisionalMealId: "P1" } } },
    }
    const provider = providerWith(
      evaluateSelectionResponse(candidate),
      proposeResponse({ candidate: mealPlanSelectionCandidateToWire(proposedCandidate) }),
      clarifyResponse({
        message: "Please choose a different packed meal that can be verified for this slot.",
        reasonCodes: [expectedFailureCode],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: ctx,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })

    expect(decisionCalls).toBe(2)
    const proposalToolMessage = result.messages.find(
      (message) => message.role === "tool" && message.name === "propose_plan",
    )
    expect(proposalToolMessage?.role).toBe("tool")
    if (proposalToolMessage?.role === "tool")
      expect(proposalToolMessage.output).toMatchObject({
        ok: false,
        category: "invalid-state",
        rejectionCodes: [expectedFailureCode],
      })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "propose_plan", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal?.kind).toBe("needs_clarification")
    expect(result.terminal?.kind).not.toBe("propose_plan")
  })

  it.each([
    "supported",
    "unsupported",
  ] as const)("checks whether the plan supports a persistent-policy outcome (%s)", async (claim) => {
    const supported = claim === "supported"
    let decisionCalls = 0
    let policyEvidence: unknown
    const decisions: DecisionsClient = {
      async decide({ questions, state }) {
        decisionCalls += 1
        const evidence = firstPolicyEvidence(state)
        policyEvidence = evidence
        const policySupportedFromEvidence =
          evidence.planCells.filter((cell) => cell.slot.startsWith("snack")).every((cell) => !cell.priorNightPrep) &&
          evidence.priorWeekPlanCells.some(
            (cell) => cell.day === "Mon" && cell.slot === "snack1" && cell.dish === "banana",
          )
        const answers = policyDecisionAnswers(
          questions,
          policySupportedFromEvidence ? 0.99 : 0.01,
          policySupportedFromEvidence ? undefined : "Mon snack1 uses prior-night prep",
        )
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers,
          usage: { inputTokens: 5, outputTokens: 0, costUsd: 0.002 },
        }
      },
    }
    const policy = {
      id: "snack-policy",
      label: "Quick school snacks",
      scope: "persistent" as const,
      value: "Every school snack requires no prior-night preparation.",
    }
    const candidate = passingCandidate()
    if (!supported) candidate.grid.Mon.snack1.priorNightPrep = true
    candidate.policyOutcomes[policy.id] = {
      outcome: "satisfied",
      rationale: "The planned snacks need no prior-night preparation.",
    }
    const responses = [evaluateResponse(candidate)]
    if (supported) responses.push(proposeResponse(proposeInput(candidate)))
    else {
      responses.push(proposeResponse(proposeInput(candidate)))
      responses.push(
        clarifyResponse({
          message: "Please revise the snack plan to meet the no-prior-prep policy.",
          reasonCodes: ["persistent_policy_outcome_unsubstantiated"],
          interaction: { kind: "reply" },
        }),
      )
    }
    const provider = providerWith(...responses)
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: contextWithCandidateDefinitions(
        context({
          customPolicies: [policy],
          priorWeekPlan: { Mon: { snack1: cell("banana", ["banana"], "snack1") } },
          profile: { ...context().profile, priorNightPrepAllowed: true },
          weeklyInventory: {
            items: [{ name: "carrots", status: "unavailable", quantityNote: "out this week" }],
            notes: [],
          },
        }),
        candidate,
      ),
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })

    expect(decisionCalls).toBe(1)
    expect(policyEvidence).toMatchObject({
      policyId: policy.id,
      policy: policy.value,
      recordedOutcome: "satisfied",
      rationale: "The planned snacks need no prior-night preparation.",
      easyBuys: [],
      weeklyInventory: {
        items: [{ name: "carrots", status: "unavailable", quantityNote: "out this week" }],
        notes: [],
      },
      priorWeekPlanCells: [
        expect.objectContaining({
          day: "Mon",
          slot: "snack1",
          dish: "banana",
          ingredients: ["banana"],
          cookMinutes: 0,
          priorNightPrep: false,
        }),
      ],
      planCells: expect.arrayContaining([
        expect.objectContaining({
          day: "Mon",
          slot: "snack1",
          dish: "paratha",
          ingredients: ["wheat flour"],
          cookMinutes: 0,
          priorNightPrep: !supported,
        }),
      ]),
    })
    expect(result.terminal?.kind).toBe(supported ? "propose_plan" : "needs_clarification")
    if (!supported) {
      const evaluationMessage = result.messages.find(
        (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
      )
      if (evaluationMessage?.role === "tool")
        expect(evaluationMessage.output).toMatchObject({
          ok: true,
          output: {
            pass: false,
            failures: [
              expect.objectContaining({
                code: "persistent_policy_outcome_unsubstantiated",
                detail: expect.stringMatching(new RegExp(`${policy.label}.*${policy.id}`)),
              }),
            ],
          },
        })
      const proposalMessage = result.messages.find(
        (message) => message.role === "tool" && message.name === "propose_plan",
      )
      if (proposalMessage?.role === "tool")
        expect(proposalMessage.output).toMatchObject({
          ok: false,
          category: "invalid-state",
          rejectionCodes: ["persistent_policy_outcome_unsubstantiated"],
        })
    }
  })

  it.each([
    [
      "morning cooking",
      0.01,
      "Mon snack1 has 5 minutes",
      "persistent_policy_outcome_unsubstantiated",
      "planned morning cooking",
      true,
    ],
    [
      "missing packing time",
      0.55,
      "how long Mon snack1 takes to pack",
      "persistent_policy_outcome_unverified",
      "takes to pack",
      true,
    ],
    ["missing location", 0.55, undefined, "persistent_policy_outcome_unverified", "could not identify evidence", false],
    [
      "tomatoes purchase",
      0.01,
      "tomatoes as an easy buy",
      "persistent_policy_outcome_unsubstantiated",
      "tomatoes as an easy buy",
      false,
    ],
    ["uncited purchase", 0.01, undefined, "persistent_policy_outcome_unverified", "could not identify evidence", false],
  ] as const)("returns grounded policy feedback for %s", async (scenario, score, evidence, code, detail, localized) => {
    const shopping = scenario === "tomatoes purchase" || scenario === "uncited purchase"
    const policy = {
      id: shopping ? "purchase-policy" : "dry-quick-snacks",
      label: shopping ? "Shopping limits" : "Quick school snacks",
      scope: "persistent" as const,
      value: shopping
        ? "Do not buy tomatoes this week."
        : "School snacks should usually be dry, quick to pack, and not cooked that morning.",
    }
    const candidate = passingCandidate()
    candidate.policyOutcomes[policy.id] = {
      outcome: "satisfied",
      rationale: shopping
        ? "No tomatoes are on the shopping list."
        : "No snacks are cooked that morning, and the snacks are dry and quick to pack.",
    }
    if (shopping) candidate.grid.Mon["home-lunch"] = cell("tomato rice", ["rice", "tomatoes"], "home-lunch")
    if (scenario === "morning cooking") {
      candidate.grid.Mon.snack1.dish = "crackers"
      candidate.grid.Mon.snack1.cookMinutes = 5
    }
    const base = context({ customPolicies: [policy] })
    const sessionContext = contextWithCandidateDefinitions(
      {
        ...base,
        schedule: {
          ...base.schedule,
          slots: base.schedule.slots.map((slot) => (slot.id === "snack1" ? { ...slot, maxCookMinutes: 5 } : slot)),
        },
      },
      candidate,
    )
    const decisions = policyDecisions(score, evidence)
    const onPolicyVerification = vi.fn()
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluateResponse(candidate),
        proposeResponse(proposeInput(candidate)),
        clarifyResponse({
          message: "Please clarify the plan.",
          reasonCodes: [code],
          interaction: { kind: "reply" },
        }),
      ),
      [{ role: "user", text: "plan" }],
      { context: sessionContext, easyBuyClassifier: createEasyBuyClassifier(decisions), onPolicyVerification },
    )
    expect(decisions.decide).toHaveBeenCalledTimes(1)
    expect(result.decisionUsage).toEqual({ inputTokens: 5, outputTokens: 0, costUsd: 0.002 })
    expect(onPolicyVerification).toHaveBeenCalledTimes(1)
    expect(onPolicyVerification).toHaveBeenCalledWith(1, 1, expect.objectContaining({ score, choiceConfidence: 0.91 }))
    const evaluation = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    const proposal = result.messages.find((message) => message.role === "tool" && message.name === "propose_plan")
    if (evaluation?.role !== "tool" || proposal?.role !== "tool") throw new Error("Missing policy tool outputs")
    expect(evaluation.output).toMatchObject({
      ok: true,
      output: {
        pass: false,
        failures: [
          {
            code,
            detail: expect.stringContaining(detail),
            ...(localized ? { day: "Mon", slot: "snack1" } : {}),
          },
        ],
      },
    })
    const output = JSON.stringify(evaluation.output)
    expect(output).toContain(policy.id)
    expect(output).toContain(policy.label)
    if (!localized) {
      expect(output).not.toContain('"day":')
      expect(output).not.toContain('"slot":')
    }
    if (scenario === "uncited purchase")
      expect(evaluation.output).toMatchObject({
        output: { failures: [{ detail: expect.not.stringContaining("tomatoes") }] },
      })
    expect(proposal.output).toMatchObject({ ok: false, rejectionCodes: [code] })
    expect(result.terminal?.kind).toBe("needs_clarification")
  })

  it("uses exact revision selections for packing facts and preserves uncertainty for untouched cells", async () => {
    const policy = {
      id: "snack-policy",
      label: "Dry school snacks",
      scope: "persistent" as const,
      value: "Pack dry snacks.",
    }
    const base = passingCandidate()
    base.policyOutcomes[policy.id] = { outcome: "satisfied", rationale: "The snacks are dry." }
    const feedback = { id: "edit-snack", text: "Use poha for Monday snack1.", scope: { day: "Mon", slot: "snack1" } }
    const sessionContext = context({
      customPolicies: [policy],
      request: { kind: "revision", text: feedback.text },
      feedbackItems: [feedback],
      recentPlan: base.grid,
    })
    const patch = { grid: { Mon: { snack1: { mealDefinitionId: "fixture_poha_snack1" } } } }
    const decisions = policyDecisions(0.55)
    vi.mocked(decisions.decide).mockImplementationOnce(async ({ state, questions }) => {
      const { planCells } = firstPolicyEvidence(state)
      expect(planCells.find((cell) => cell.day === "Mon" && cell.slot === "snack1")).toMatchObject({
        packedFood: { dry: true, suitable: true },
      })
      expect(planCells.find((cell) => cell.day === "Tue" && cell.slot === "snack1")).not.toHaveProperty("packedFood")
      const choice = questions.persistent_policy_evidence_0
      if (choice?.type !== "choice") throw new Error("Expected an evidence choice")
      expect(Object.values(choice.criteria)).not.toContainEqual(expect.stringContaining("whether Mon snack1 is dry"))
      return {
        id: "gen",
        model: "decisions",
        provider: "OpenAI",
        answers: policyDecisionAnswers(questions, 0.55, "whether Tue snack1 is dry"),
        usage: { inputTokens: 5, outputTokens: 0, costUsd: 0.002 },
      }
    })
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluatePatchResponse(patch),
        clarifyResponse({
          message: "Is Tuesday's snack dry?",
          reasonCodes: ["persistent_policy_outcome_unverified"],
          interaction: { kind: "reply" },
        }),
      ),
      [{ role: "user", text: feedback.text }],
      { context: sessionContext, revisionBaseCandidate: base, easyBuyClassifier: createEasyBuyClassifier(decisions) },
    )
    const evaluation = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    if (evaluation?.role !== "tool") throw new Error("Missing policy evaluation")
    expect(evaluation.output).toMatchObject({
      ok: true,
      output: {
        failures: [
          {
            code: "persistent_policy_outcome_unverified",
            day: "Tue",
            slot: "snack1",
            detail: expect.stringContaining("whether Tue snack1 is dry"),
          },
        ],
      },
    })
  })

  it("reclassifies repaired evidence after an unusable answer and counts returned usage once per request", async () => {
    const policy = {
      id: "purchase-policy",
      label: "Shopping limits",
      scope: "persistent" as const,
      value: "Do not buy tomatoes.",
    }
    const repaired = passingCandidate()
    repaired.policyOutcomes[policy.id] = { outcome: "satisfied", rationale: "Nothing needs buying." }
    const candidate = structuredClone(repaired)
    candidate.grid.Mon["home-lunch"] = cell("tomato rice", ["rice", "tomatoes"], "home-lunch")
    const initial = contextWithCandidateDefinitions(context({ customPolicies: [policy] }), candidate)
    const sessionContext = {
      ...initial,
      profile: {
        ...initial.profile,
        mealDefinitions: [...(initial.profile.mealDefinitions ?? []), fixtureDefinition("paratha", "home-lunch")],
      },
    }
    const decisions = policyDecisions(0.99)
    const decide = vi.mocked(decisions.decide)
    const usage = { inputTokens: 5, outputTokens: 0, costUsd: 0.002 }
    decide
      .mockImplementationOnce(async ({ questions }) => ({
        id: "missing-primary",
        model: "decisions",
        provider: "OpenAI",
        answers: policyDecisionAnswers(questions, undefined),
        usage,
      }))
      .mockImplementationOnce(async ({ questions }) => ({
        id: "contradicted",
        model: "decisions",
        provider: "OpenAI",
        answers: policyDecisionAnswers(questions, 0.01, "tomatoes as an easy buy"),
        usage,
      }))
    const onPolicyVerification = vi.fn()
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluateResponse(candidate),
        evaluateResponse(candidate),
        evaluateResponse(repaired),
        proposeResponse(proposeInput(repaired)),
      ),
      [{ role: "user", text: "plan" }],
      { context: sessionContext, easyBuyClassifier: createEasyBuyClassifier(decisions), onPolicyVerification },
    )
    expect(result.terminal?.kind).toBe("propose_plan")
    expect(decide).toHaveBeenCalledTimes(3)
    expect(result.decisionUsage).toEqual({ inputTokens: 15, outputTokens: 0, costUsd: 0.006 })
    expect(onPolicyVerification.mock.calls.map(([batch, , diagnostic]) => [batch, diagnostic.verdict])).toEqual([
      [1, "verifier-error"],
      [2, "contradicted"],
      [3, "supported"],
    ])
  })

  it("retains a valid policy contradiction while retrying only a failed policy", async () => {
    const candidate = passingCandidate()
    const policies = [
      { id: "first", label: "First", scope: "persistent" as const, value: "Avoid morning cooking." },
      { id: "second", label: "Second", scope: "persistent" as const, value: "Keep meals simple." },
    ]
    for (const policy of policies) candidate.policyOutcomes[policy.id] = { outcome: "satisfied", rationale: "Done." }
    const sessionContext = contextWithCandidateDefinitions(context({ customPolicies: policies }), candidate)
    const decisions = policyDecisions(0.99)
    const decide = vi.mocked(decisions.decide)
    decide.mockImplementationOnce(async ({ questions }) => {
      const answers = policyDecisionAnswers(questions, 0.01, "morning cooking")
      delete answers.persistent_policy_1
      return {
        id: "mixed",
        model: "decisions",
        provider: "OpenAI",
        answers,
        usage: { inputTokens: 1, outputTokens: 0, costUsd: 0 },
      }
    })
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluateResponse(candidate),
        evaluateResponse(candidate),
        clarifyResponse({
          message: "Please clarify.",
          reasonCodes: ["persistent_policy_outcome_unsubstantiated"],
          interaction: { kind: "reply" },
        }),
      ),
      [{ role: "user", text: "plan" }],
      { context: sessionContext, easyBuyClassifier: createEasyBuyClassifier(decisions) },
    )
    expect(decide).toHaveBeenCalledTimes(2)
    const retryQuestions = decide.mock.calls[1][0].questions
    expect(Object.keys(retryQuestions).filter((key) => key.startsWith("persistent_policy_"))).toEqual([
      "persistent_policy_0",
      "persistent_policy_evidence_0",
    ])
    expect(decide.mock.calls[1][0].state).toMatchObject({
      policyEvidence: { persistent_policy_0: { policyId: "second" } },
    })
    const evaluations = result.messages.filter(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluations[1]).toMatchObject({
      output: {
        output: {
          failures: [{ code: "persistent_policy_outcome_unsubstantiated", detail: expect.stringContaining("First") }],
        },
      },
    })
  })

  it.each([
    "supported",
    "contradicted",
  ] as const)("retries an unscored typed %s verdict with unchanged evidence", async (choice) => {
    const candidate = passingCandidate()
    const policy = {
      id: "typed",
      label: "Typed",
      scope: "persistent" as const,
      value: "Reference",
      rules: [
        {
          id: "rule",
          type: "free-form" as const,
          instruction: "Keep meals simple",
          onFailure: "block" as const,
          onUncertainty: "block" as const,
          onTradeOff: "warn" as const,
        },
      ],
    }
    candidate.policyOutcomes["typed/rule"] = { outcome: "satisfied", rationale: "Simple." }
    const decide = vi.fn<DecisionsClient["decide"]>()
    decide.mockImplementation(async ({ questions }) => ({
      id: "typed",
      model: "decisions",
      provider: "OpenAI",
      answers: Object.fromEntries(
        Object.entries(questions).map(([id, question]) => [
          id,
          question.type === "choice"
            ? decide.mock.calls.length === 1
              ? { type: "choice" as const, choice }
              : { type: "choice" as const, choice: "supported", probabilities: { supported: 0.99 } }
            : { type: "noul" as const, noul: 0.99 },
        ]),
      ),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    }))
    const result = await runMealPlanningAgentSession(
      providerWith(evaluateResponse(candidate), evaluateResponse(candidate), proposeResponse(proposeInput(candidate))),
      [{ role: "user", text: "plan" }],
      {
        context: contextWithCandidateDefinitions(context({ customPolicies: [policy] }), candidate),
        easyBuyClassifier: createEasyBuyClassifier({ decide }),
      },
    )
    expect(decide).toHaveBeenCalledTimes(2)
    expect(decide.mock.calls[1][0].questions.persistent_policy_0).toEqual(
      decide.mock.calls[0][0].questions.persistent_policy_0,
    )
    const evaluations = result.messages.filter(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluations[0]).toMatchObject({
      output: {
        output: {
          pass: false,
          policyRuleResults: expect.arrayContaining([
            expect.objectContaining({ ruleId: "rule", verdict: "uncertain", disposition: "block" }),
          ]),
        },
      },
    })
    expect(evaluations[1]).toMatchObject({
      output: {
        output: {
          pass: true,
          policyRuleResults: expect.arrayContaining([
            expect.objectContaining({ ruleId: "rule", verdict: "supported", disposition: "none" }),
          ]),
        },
      },
    })
    expect(result.terminal?.kind).toBe("propose_plan")
  })

  it("retains a typed rule verdict while retrying an unavailable legacy policy", async () => {
    const candidate = passingCandidate()
    const policies = [
      {
        id: "typed",
        label: "Typed",
        scope: "persistent" as const,
        value: "Reference",
        rules: [
          {
            id: "rule",
            type: "free-form" as const,
            instruction: "Keep meals simple",
            onFailure: "block" as const,
            onUncertainty: "block" as const,
            onTradeOff: "warn" as const,
          },
        ],
      },
      { id: "legacy", label: "Legacy", scope: "persistent" as const, value: "Avoid morning cooking." },
    ]
    candidate.policyOutcomes["typed/rule"] = { outcome: "satisfied", rationale: "Simple." }
    candidate.policyOutcomes.legacy = { outcome: "satisfied", rationale: "Done." }
    const decisions = policyDecisions(0.99)
    const decide = vi.mocked(decisions.decide)
    decide.mockImplementationOnce(async ({ questions }) => {
      const answers = policyDecisionAnswers(questions, 0.99)
      answers.persistent_policy_0 = { type: "choice", choice: "contradicted", probabilities: { contradicted: 0.99 } }
      delete answers.persistent_policy_1
      return {
        id: "mixed",
        model: "decisions",
        provider: "OpenAI",
        answers,
        usage: { inputTokens: 1, outputTokens: 0, costUsd: 0 },
      }
    })
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluateResponse(candidate),
        evaluateResponse(candidate),
        clarifyResponse({
          message: "Please clarify.",
          reasonCodes: ["persistent_policy_outcome_unsubstantiated"],
          interaction: { kind: "reply" },
        }),
      ),
      [{ role: "user", text: "plan" }],
      {
        context: contextWithCandidateDefinitions(context({ customPolicies: policies }), candidate),
        easyBuyClassifier: createEasyBuyClassifier(decisions),
      },
    )
    expect(decide).toHaveBeenCalledTimes(2)
    expect(decide.mock.calls[1][0].state).toMatchObject({
      policyEvidence: { persistent_policy_0: { policyId: "legacy" } },
    })
    const evaluations = result.messages.filter(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluations[1]).toMatchObject({
      output: {
        output: {
          policyRuleResults: expect.arrayContaining([
            expect.objectContaining({
              policyId: "typed",
              ruleId: "rule",
              verdict: "contradicted",
              disposition: "block",
            }),
          ]),
        },
      },
    })
  })

  it("uses a later valid policy verdict when returning to an earlier cached batch", async () => {
    const candidate = passingCandidate()
    const policies = ["first", "second"].map((id) => ({
      id,
      label: id,
      scope: "persistent" as const,
      value: "Keep meals simple.",
    }))
    candidate.policyOutcomes = Object.fromEntries(
      policies.map(({ id }) => [id, { outcome: "satisfied", rationale: "Done." }]),
    )
    const changed = structuredClone(candidate)
    changed.policyOutcomes.second.rationale = "Still simple."
    const sessionContext = contextWithCandidateDefinitions(context({ customPolicies: policies }), candidate)
    const decisions = policyDecisions(0.99)
    const decide = vi.mocked(decisions.decide)
    decide.mockImplementationOnce(async ({ questions }) => ({
      id: "missing-first",
      model: "decisions",
      provider: "OpenAI",
      answers: policyDecisionAnswers(questions, undefined),
      usage: { inputTokens: 1, outputTokens: 0, costUsd: 0 },
    }))
    const result = await runMealPlanningAgentSession(
      providerWith(evaluateResponse(candidate), evaluateResponse(changed), proposeResponse(proposeInput(candidate))),
      [{ role: "user", text: "plan" }],
      { context: sessionContext, easyBuyClassifier: createEasyBuyClassifier(decisions) },
    )
    expect(decide).toHaveBeenCalledTimes(2)
    expect(result.terminal?.kind).toBe("propose_plan")
  })

  it("retries unanswered packing and policy checks without rechecking a valid policy", async () => {
    const { ctx, candidate, toast } = toastPackingFixture()
    ctx.provisionalMealDefinitions = [{ ...toast, id: "saved-toast", status: "provisional" }]
    const policies = ["first", "second"].map((id) => ({
      id,
      label: id,
      scope: "persistent" as const,
      value: "Keep meals simple.",
    }))
    ctx.customPolicies = policies
    candidate.policyOutcomes = Object.fromEntries(
      policies.map(({ id }) => [id, { outcome: "satisfied", rationale: "Done." }]),
    )
    candidate.grid.Mon.snack1 = { provisionalMealId: "P1" }
    const decisions = policyDecisions(0.99)
    const decide = vi.mocked(decisions.decide)
    decide.mockImplementationOnce(async ({ questions }) => {
      const answers = policyDecisionAnswers(questions, 0.99)
      delete answers.packed_meal_0
      delete answers.persistent_policy_1
      return {
        id: "partial",
        model: "decisions",
        provider: "OpenAI",
        answers,
        usage: { inputTokens: 1, outputTokens: 0, costUsd: 0 },
      }
    })
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluateSelectionResponse(candidate),
        evaluateSelectionResponse(candidate),
        proposeResponse({ candidate: mealPlanSelectionCandidateToWire(candidate) }),
      ),
      [{ role: "user", text: "plan" }],
      { context: ctx, easyBuyClassifier: createEasyBuyClassifier(decisions) },
    )
    expect(decide).toHaveBeenCalledTimes(2)
    expect(Object.keys(decide.mock.calls[1][0].questions)).toEqual([
      "packed_meal_0",
      "persistent_policy_0",
      "persistent_policy_evidence_0",
    ])
    const evaluations = result.messages.filter(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluations[0]).toMatchObject({
      output: {
        output: {
          pass: false,
          failures: expect.arrayContaining([
            { code: "packed_slot_unverified", detail: expect.any(String), day: "Mon", slot: "snack1" },
          ]),
        },
      },
    })
    expect(evaluations[1]).toMatchObject({ output: { output: { pass: true } } })
    expect(result.terminal?.kind).toBe("propose_plan")
  })

  it("skips policy verification when a deterministic hard exclusion fails", async () => {
    const candidate = passingCandidate()
    candidate.policyOutcomes.snacks = { outcome: "satisfied", rationale: "Snacks are dry." }
    const sessionContext = context({
      profile: { ...context().profile, dietaryExclusions: ["wheat flour"] },
      customPolicies: [{ id: "snacks", label: "Snacks", scope: "persistent", value: "Serve dry snacks." }],
    })
    const decisions = policyDecisions(0.99)
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluateResponse(candidate),
        proposeResponse(proposeInput(candidate)),
        clarifyResponse({
          message: "Please choose a wheat-free option.",
          reasonCodes: ["hard_exclusion"],
          interaction: { kind: "reply" },
        }),
      ),
      [{ role: "user", text: "plan" }],
      { context: sessionContext, easyBuyClassifier: createEasyBuyClassifier(decisions) },
    )
    expect(decisions.decide).not.toHaveBeenCalled()
    const proposal = result.messages.find((message) => message.role === "tool" && message.name === "propose_plan")
    if (proposal?.role !== "tool") throw new Error("Missing proposal output")
    expect(proposal.output).toMatchObject({ ok: false, rejectionCodes: ["hard_exclusion"] })
  })

  it("does not reuse a persistent-policy verdict after prior-week snack evidence changes", async () => {
    const candidate = passingCandidate()
    const policy = {
      id: "prior-week-snacks",
      label: "Compare weekday snacks",
      scope: "persistent" as const,
      value: "Consider the same weekday's prior-week snack when evaluating repetition.",
    }
    candidate.policyOutcomes[policy.id] = {
      outcome: "satisfied",
      rationale: "The current snack was assessed against the same weekday last week.",
    }
    const sessionContext = contextWithCandidateDefinitions(
      context({
        customPolicies: [policy],
        priorWeekPlan: { Mon: { snack1: cell("apple", ["apple"], "snack1") } },
      }),
      candidate,
    )
    const priorWeekSnacks: string[][] = []
    const decisions: DecisionsClient = {
      async decide({ questions, state }) {
        const { priorWeekPlanCells } = firstPolicyEvidence(state)
        priorWeekSnacks.push(
          priorWeekPlanCells.filter((cell) => cell.slot.startsWith("snack")).map((cell) => cell.dish),
        )
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: policyDecisionAnswers(questions, 0.99),
          usage: { inputTokens: 5, outputTokens: 0, costUsd: 0.002 },
        }
      },
    }
    const responses = [evaluateResponse(candidate), proposeResponse(proposeInput(candidate))]
    let providerCalls = 0
    const provider: ToolProviderClient = {
      async generate() {
        providerCalls += 1
        if (providerCalls === 2)
          sessionContext.priorWeekPlan = { Mon: { snack1: cell("banana", ["banana"], "snack1") } }
        const response = responses.shift()
        if (!response) throw new Error("unexpected provider call")
        return response
      },
    }

    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: sessionContext,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })

    expect(priorWeekSnacks).toEqual([["apple"], ["banana"]])
    expect(result.terminal?.kind).toBe("propose_plan")
  })

  it.each([
    ["supported", 0.95, "block", "warn", true, "supported"],
    ["contradicted", 0.95, "block", "warn", false, "contradicted"],
    ["contradicted", 0.55, "block", "warn", true, "uncertain"],
    ["uncertain", 0.99, "warn", "block", false, "uncertain"],
    ["contradicted", 0.95, "warn", "block", true, "contradicted"],
  ] as const)("enforces typed clarification %s at %s", async (choice, probability, onFailure, onUncertainty, passes, verdict) => {
    const candidate = passingCandidate()
    candidate.policyOutcomes["variety/favourite"] = { outcome: "needs-clarification", rationale: "Need evidence" }
    const policy = {
      id: "variety",
      label: "Variety",
      scope: "persistent" as const,
      value: "Reference",
      rules: [
        {
          id: "limit",
          type: "structured" as const,
          evaluator: "weekly-dish-limit-v1" as const,
          parameters: { maxAppearances: 100 },
          onFailure: "block" as const,
          onUncertainty: "block" as const,
        },
        {
          id: "favourite",
          type: "free-form" as const,
          instruction: "Only repeat favourites",
          onFailure,
          onUncertainty,
          onTradeOff: "warn" as const,
        },
      ],
    }
    const questionsSeen: string[][] = []
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        questionsSeen.push(Object.keys(questions))
        return {
          id: "id",
          model: "model",
          provider: "provider",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              id.startsWith("persistent_policy_")
                ? { type: "choice" as const, choice, probabilities: { [choice]: probability } }
                : { type: "noul" as const, noul: 0.99 },
            ]),
          ),
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        }
      },
    }
    const provider = providerWith(
      evaluateResponse(candidate),
      ...(passes
        ? [proposeResponse(proposeInput(candidate))]
        : [
            clarifyResponse({
              message: "Please clarify.",
              reasonCodes: [
                verdict === "contradicted"
                  ? "persistent_policy_outcome_unsubstantiated"
                  : "persistent_policy_outcome_unverified",
              ],
              interaction: { kind: "reply" },
            }),
          ]),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: contextWithCandidateDefinitions(context({ customPolicies: [policy] }), candidate),
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })
    const evaluation = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluation?.role).toBe("tool")
    if (evaluation?.role !== "tool") throw new Error("missing evaluation")
    expect(evaluation.output).toMatchObject({
      ok: true,
      output: {
        pass: passes,
        policyRuleResults: expect.arrayContaining([
          expect.objectContaining({
            policyId: "variety",
            ruleId: "favourite",
            verdict,
            disposition: passes && verdict === "supported" ? "none" : passes ? "warn" : "block",
          }),
        ]),
      },
    })
    const wireOutput = evaluation.output as { ok: boolean; output: Record<string, unknown> }
    if (wireOutput.ok) {
      const combined = mealPlanEvaluationSchema.parse({
        ...wireOutput.output,
        comparison: { status: "unavailable" },
      })
      expect(combined.comparison).toEqual({ status: "unavailable" })
      expect(combined.policyRuleResults).toEqual(
        expect.arrayContaining([expect.objectContaining({ ruleId: "favourite" })]),
      )
      expect(combined.policySnapshot).toEqual([policy])
    }
    expect(questionsSeen[0].filter((id) => id.startsWith("persistent_policy_"))).toHaveLength(1)
    if (passes)
      expect(result.terminal).toMatchObject({ kind: "propose_plan", evaluation: { policySnapshot: [policy] } })
  })

  it("returns a warning for a verified typed trade-off and snapshots it with the proposal", async () => {
    const candidate = passingCandidate()
    candidate.policyOutcomes["custom/free"] = { outcome: "trade-off", rationale: "A compromise" }
    const policy = {
      id: "custom",
      label: "Custom",
      scope: "persistent" as const,
      value: "Reference",
      rules: [
        {
          id: "free",
          type: "free-form" as const,
          instruction: "Prefer variety",
          onFailure: "block" as const,
          onUncertainty: "block" as const,
          onTradeOff: "warn" as const,
        },
      ],
    }
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        return {
          id: "id",
          model: "model",
          provider: "provider",
          answers: Object.fromEntries(
            Object.entries(questions).map(([id, question]) => [
              id,
              question.type === "choice"
                ? { type: "choice" as const, choice: "supported", probabilities: { supported: 0.99 } }
                : { type: "noul" as const, noul: 0.99 },
            ]),
          ),
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        }
      },
    }
    const result = await runMealPlanningAgentSession(
      providerWith(evaluateResponse(candidate), proposeResponse(proposeInput(candidate))),
      [{ role: "user", text: "plan" }],
      {
        context: contextWithCandidateDefinitions(context({ customPolicies: [policy] }), candidate),
        easyBuyClassifier: createEasyBuyClassifier(decisions),
      },
    )
    expect(result.terminal).toMatchObject({
      kind: "propose_plan",
      evaluation: {
        pass: true,
        policySnapshot: [policy],
        policyRuleResults: [
          {
            policyId: "custom",
            ruleId: "free",
            verdict: "supported",
            disposition: "warn",
            claim: { outcome: "trade-off" },
          },
        ],
      },
    })
  })

  it("reports a blocked verified trade-off as a compromise", async () => {
    const candidate = passingCandidate()
    candidate.policyOutcomes["custom/free"] = { outcome: "trade-off", rationale: "A compromise" }
    const policy = {
      id: "custom",
      label: "Custom",
      scope: "persistent" as const,
      value: "Reference",
      rules: [
        {
          id: "free",
          type: "free-form" as const,
          instruction: "Prefer variety",
          onFailure: "block" as const,
          onUncertainty: "block" as const,
          onTradeOff: "block" as const,
        },
      ],
    }
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        return {
          id: "id",
          model: "model",
          provider: "provider",
          answers: Object.fromEntries(
            Object.entries(questions).map(([id, question]) => [
              id,
              question.type === "choice"
                ? { type: "choice" as const, choice: "supported", probabilities: { supported: 0.99 } }
                : { type: "noul" as const, noul: 0.99 },
            ]),
          ),
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        }
      },
    }
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluateResponse(candidate),
        clarifyResponse({
          message: "Please clarify.",
          reasonCodes: ["persistent_policy_outcome_unsubstantiated"],
          interaction: { kind: "reply" },
        }),
      ),
      [{ role: "user", text: "plan" }],
      {
        context: contextWithCandidateDefinitions(context({ customPolicies: [policy] }), candidate),
        easyBuyClassifier: createEasyBuyClassifier(decisions),
      },
    )
    const evaluation = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluation).toMatchObject({
      output: {
        ok: true,
        output: {
          pass: false,
          failures: [
            expect.objectContaining({
              code: "persistent_policy_outcome_unsubstantiated",
              detail: expect.stringContaining("verified compromise; remove"),
            }),
          ],
        },
      },
    })
  })

  it("reclassifies a typed rule when only the favourite marker changes", async () => {
    const candidate = passingCandidate()
    candidate.policyOutcomes["variety/favourite"] = { outcome: "satisfied", rationale: "Favourite" }
    const policy = {
      id: "variety",
      label: "Variety",
      scope: "persistent" as const,
      value: "Reference",
      rules: [
        {
          id: "favourite",
          type: "free-form" as const,
          instruction: "Only repeat favourites",
          onFailure: "block" as const,
          onUncertainty: "block" as const,
          onTradeOff: "warn" as const,
        },
      ],
    }
    const sessionContext = contextWithCandidateDefinitions(
      context({ customPolicies: [policy], requestedRepeats: ["paratha"] }),
      candidate,
    )
    const markers: boolean[] = []
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        const question = questions.persistent_policy_0
        const facts =
          question?.type === "choice" && typeof question.instructions !== "string" ? question.instructions : {}
        const favourite = (facts.favouriteMarkers as Record<string, boolean>).paratha
        markers.push(favourite)
        return {
          id: "id",
          model: "model",
          provider: "provider",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              id.startsWith("persistent_policy_")
                ? {
                    type: "choice" as const,
                    choice: favourite ? "supported" : "contradicted",
                    probabilities: { [favourite ? "supported" : "contradicted"]: 0.99 },
                  }
                : { type: "noul" as const, noul: 0.99 },
            ]),
          ),
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        }
      },
    }
    const responses = [
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate)),
      clarifyResponse({
        message: "Please clarify.",
        reasonCodes: ["persistent_policy_outcome_unsubstantiated"],
        interaction: { kind: "reply" },
      }),
    ]
    let calls = 0
    const provider: ToolProviderClient = {
      async generate() {
        if (++calls === 2) sessionContext.profile.foodPreferences.favourites = []
        const response = responses.shift()
        if (!response) throw new Error("unexpected provider call")
        return response
      },
    }
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: sessionContext,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })
    expect(markers).toEqual([true, false])
    expect(result.terminal?.kind).toBe("needs_clarification")
  })

  it("keeps known ordinary peanuts out of classifier outage failures", async () => {
    const candidate: MealPlanCandidate = {
      ...passingCandidate(),
      grid: gridWith(
        "Mon",
        "breakfast",
        cell("breakfast mix", ["plain peanuts", "roasted peanut", "carrot"], "breakfast"),
      ),
      easyBuys: ["plain peanuts", "roasted peanut", "carrot"],
    }
    const decisions: DecisionsClient = {
      async decide() {
        throw new Error("Decisions endpoint unavailable")
      },
    }
    const provider = providerWith(
      evaluateResponse(candidate),
      clarifyResponse({
        message: "Please review the plan.",
        reasonCodes: ["easy_buy_not_ordinary"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: contextWithCandidateDefinitions(context(), candidate),
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })
    const evaluation = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluation?.role).toBe("tool")
    if (evaluation?.role !== "tool") throw new Error("missing evaluation")
    const output = JSON.stringify(evaluation.output)
    expect(output).toContain('easy buy \\"carrot\\" could not be verified')
    expect(output).not.toContain('easy buy \\"plain peanuts\\" could not be verified')
    expect(output).not.toContain('easy buy \\"roasted peanut\\" could not be verified')
    expect(output).not.toContain("packed_slot_unverified")
  })

  it.each([
    ["network failure", undefined, "request-failure", "the verifier was unavailable"],
    ["invalid JSON", "<private provider payload>", "protocol-error", "the verifier returned no usable verdict"],
    ["null JSON", "null", "protocol-error", "the verifier returned no usable verdict"],
  ] as const)("blocks a proposal and retries after %s from Decisions", async (_, body, failure, explanation) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (body === undefined) throw new TypeError("Decisions network failure")
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })
    })
    onTestFinished(() => fetch.mockRestore())
    const policy = {
      id: "snack-policy",
      label: "Dry school snacks",
      scope: "persistent" as const,
      value: "Every school snack is dry.",
    }
    const candidate = passingCandidate()
    candidate.policyOutcomes[policy.id] = { outcome: "satisfied", rationale: "The planned snacks are dry." }
    const clarification = clarifyResponse({
      message: "I could not verify the dry-snack policy claim. Please review the plan.",
      reasonCodes: ["persistent_policy_verifier_error"],
      interaction: { kind: "reply" },
    })
    const responses = [evaluateResponse(candidate), proposeResponse(proposeInput(candidate))]
    const provider: ToolProviderClient = {
      generate: vi.fn().mockImplementation(async () => responses.shift() ?? clarification),
    }
    const onPolicyVerification = vi.fn()
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], {
      context: contextWithCandidateDefinitions(context({ customPolicies: [policy] }), candidate),
      easyBuyClassifier: createEasyBuyClassifier(createOpenRouterDecisionsClient("test-key")),
      onPolicyVerification,
    })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(onPolicyVerification.mock.calls).toEqual(
      [1, 2].map((batch) => [batch, 1, { verdict: "verifier-error", reason: failure }]),
    )
    expect(result.decisionUsage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 })
    expect(result.terminal).toMatchObject({
      kind: "needs_clarification",
      reasonCodes: ["persistent_policy_verifier_error"],
    })
    const evaluationMessage = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    if (evaluationMessage?.role !== "tool") throw new Error("Missing policy evaluation")
    expect(evaluationMessage.output).toMatchObject({
      ok: true,
      output: {
        failures: expect.arrayContaining([
          expect.objectContaining({
            code: "persistent_policy_verifier_error",
            detail: expect.stringContaining(`${explanation} (policy id: ${policy.id})`),
          }),
        ]),
      },
    })
    expect(JSON.stringify(evaluationMessage.output)).not.toContain("private provider payload")
    const proposalMessage = result.messages.find(
      (message) => message.role === "tool" && message.name === "propose_plan",
    )
    if (proposalMessage?.role !== "tool") throw new Error("Missing proposal rejection")
    expect(proposalMessage.output).toMatchObject({
      ok: false,
      category: "invalid-state",
      rejectionCodes: ["persistent_policy_verifier_error"],
    })
  })

  it("requires needs_clarification to include every evaluator failure", async () => {
    const provider = providerWith(
      evaluateResponse(failingCandidate()),
      clarifyResponse({
        message: "What should lunch be?",
        reasonCodes: ["missing_slot"],
        interaction: { kind: "reply" },
      }),
      clarifyResponse({
        message: "Keep a familiar dish for the mornings.",
        reasonCodes: ["unknown_meal_definition"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: context() })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "needs_clarification", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes: ["unknown_meal_definition"] })
  })

  it("allows a targeted clarification with no evaluator failure for vague feedback", async () => {
    const provider = providerWith(
      clarifyResponse({
        message: "What should improve most: speed, nutrition, packing dryness, preference, or inventory use?",
        reasonCodes: [],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "Make this better." }], {
      context: context({
        request: { kind: "revision", text: "Make this better." },
        feedbackItems: [{ id: "tg-vague", text: "Make this better." }],
      }),
    })
    expect(result.completed).toBe(true)
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes: [] })
  })

  it("rejects propose_plan when a revision's raw feedback is left unrepresented", async () => {
    const raw = [{ id: "tg-1", text: "Wed lunch: too oily" }]
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse(proposeInput(passingCandidate(), [{ id: "tg-other", text: "ignored" }])),
      clarifyResponse({
        message: "Which meal should change?",
        reasonCodes: ["missing_slot"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "less oily" }], {
      context: context({ request: { kind: "revision", text: "less oily" }, feedbackItems: raw }),
    })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "propose_plan", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal?.kind).toBe("needs_clarification")
  })

  it("rejects a scoped revision that changes the cell but still violates authoritative feedback", async () => {
    const { candidate, feedback, context: revisionContext } = noPaneerRevision()
    expect(evaluateMealPlan(candidate, revisionContext).pass).toBe(true)
    const decisions = feedbackDecisions()
    const provider = providerWith(
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate, [{ id: feedback.id, text: feedback.text, scope: feedback.scope }])),
      clarifyResponse({
        message: "The Wednesday home lunch still contains paneer. Please choose a paneer-free meal.",
        reasonCodes: ["unaddressed_feedback"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: feedback.text }], {
      context: revisionContext,
      easyBuyClassifier: createEasyBuyClassifier(decisions.client),
    })

    expect(decisions.calls()).toBe(1)
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes: ["unaddressed_feedback"] })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "propose_plan", outcome: "failed", failureCategory: "invalid-state" }),
    )
    const proposalMessage = result.messages.find(
      (message) => message.role === "tool" && message.name === "propose_plan",
    )
    if (proposalMessage?.role === "tool")
      expect(proposalMessage.output).toMatchObject({
        ok: false,
        category: "invalid-state",
        rejectionCodes: ["unaddressed_feedback"],
      })
    expect(result.decisionUsage).toEqual({ inputTokens: 10, outputTokens: 2, costUsd: 0.005 })
  })

  it.each([
    ["Yes, poha is fine", true],
    ["No, not poha", false],
  ])("provides accepted clarification exchanges to scoped feedback checks: %s", async (answer, approved) => {
    const { candidate, feedback, context: revisionContext } = noPaneerRevision()
    candidate.grid.Wed["home-lunch"] = cell("poha", ["rice"], "home-lunch")
    const question = "Is poha an acceptable replacement?"
    let evidence: Record<string, unknown> | undefined
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        const check = questions.feedback_0
        if (check?.type === "noul" && typeof check.instructions !== "string")
          evidence = check.instructions as Record<string, unknown>
        return {
          id: "gen",
          model: "test",
          provider: "test",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              {
                type: "noul" as const,
                noul: id === "feedback_0" && !approved ? 0.01 : 0.99,
              },
            ]),
          ),
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        }
      },
    }
    const provider = providerWith(
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate)),
      clarifyResponse({
        message: "Which replacement works?",
        reasonCodes: ["unaddressed_feedback"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(
      provider,
      [
        { role: "user", text: feedback.text },
        {
          role: "assistant",
          toolCalls: [{ id: "bad", name: "needs_clarification", input: { message: "Rejected question?" } }],
        },
        { role: "tool", toolCallId: "bad", name: "needs_clarification", output: { ok: false } },
        { role: "user", text: "Unrelated reply" },
        { role: "assistant", toolCalls: [{ id: "q", name: "needs_clarification", input: { message: question } }] },
        {
          role: "tool",
          toolCallId: "q",
          name: "needs_clarification",
          output: { ok: true, output: { accepted: true } },
        },
        { role: "user", text: answer },
      ],
      {
        context: contextWithCandidateDefinitions(revisionContext, candidate),
        easyBuyClassifier: createEasyBuyClassifier(decisions),
      },
    )

    expect(evidence).toMatchObject({
      feedback: feedback.text,
      scope: feedback.scope,
      clarificationExchanges: [{ question, answer }],
    })
    expect(result.terminal?.kind).toBe(approved ? "propose_plan" : "needs_clarification")
  })

  it("classifies a feedback scope absent from both plans and rejects an ID-only rationale", async () => {
    const candidate = passingCandidate()
    const feedback = {
      id: "tg-no-sunday-cell",
      text: "Keep Sunday home lunch as planned and explain why the swap was impractical",
      target: { kind: "cell" as const, day: "Sun", slot: "home-lunch" },
      scope: { day: "Sun", slot: "home-lunch" },
    }
    const policy = {
      id: "feedback-rationale",
      label: "Feedback rationale",
      scope: "current_week" as const,
      value: "Provide a reason for an impractical request.",
    }
    candidate.policyOutcomes[policy.id] = { outcome: "trade-off", rationale: feedback.id }
    const revisionContext = contextWithCandidateDefinitions(
      context({
        request: { kind: "revision", text: feedback.text },
        feedbackItems: [feedback],
        recentPlan: candidate.grid,
        feedbackReferencePlan: candidate.grid,
        customPolicies: [policy],
      }),
      candidate,
    )
    expect(evaluateMealPlan(candidate, revisionContext).pass).toBe(true)
    let capturedEvidence: unknown
    let decisionCalls = 0
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        decisionCalls += 1
        const question = questions.feedback_0
        if (question?.type === "noul") capturedEvidence = question.instructions
        const evidence =
          question?.type === "noul" && typeof question.instructions !== "string"
            ? (question.instructions as { hasCandidateCells?: boolean; citedOutcomes?: unknown[] })
            : undefined
        const accepted = evidence?.hasCandidateCells === true && Boolean(evidence.citedOutcomes?.length)
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              { type: "noul" as const, noul: id === "feedback_0" && !accepted ? 0.01 : 0.99 },
            ]),
          ),
          usage: { inputTokens: 7, outputTokens: 2, costUsd: 0.002 },
        }
      },
    }
    const provider = providerWith(
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate, [{ id: feedback.id, text: feedback.text, scope: feedback.scope }])),
      clarifyResponse({
        message: "There is no Sunday home lunch to keep. Please choose a scheduled meal to revise.",
        reasonCodes: ["unaddressed_feedback"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: feedback.text }], {
      context: revisionContext,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })

    expect(capturedEvidence).toMatchObject({
      scope: feedback.scope,
      beforeAfter: [],
      hasReferenceCells: false,
      hasCandidateCells: false,
      citedOutcomes: [expect.objectContaining({ policyId: policy.id, rationale: feedback.id })],
    })
    expect(decisionCalls).toBe(1)
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes: ["unaddressed_feedback"] })
    const proposalMessage = result.messages.find(
      (message) => message.role === "tool" && message.name === "propose_plan",
    )
    if (proposalMessage?.role === "tool")
      expect(proposalMessage.output).toMatchObject({
        ok: false,
        category: "invalid-state",
        rejectionCodes: ["unaddressed_feedback"],
      })
  })

  it("retries an unavailable feedback classification and accounts for only successful usage", async () => {
    const { candidate, feedback, context: revisionContext } = noPaneerRevision()
    candidate.grid.Wed["home-lunch"] = cell("poha", ["rice"], "home-lunch")
    const decisions = feedbackDecisions({ failFirst: true })
    const provider = providerWith(
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate, [{ id: feedback.id, text: feedback.text, scope: feedback.scope }])),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: feedback.text }], {
      context: contextWithCandidateDefinitions(revisionContext, candidate),
      easyBuyClassifier: createEasyBuyClassifier(decisions.client),
    })

    expect(decisions.calls()).toBe(2)
    expect(result.terminal?.kind).toBe("propose_plan")
    expect(result.decisionUsage).toEqual({ inputTokens: 10, outputTokens: 2, costUsd: 0.005 })
    const evaluationMessage = result.messages.find(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluationMessage?.role).toBe("tool")
    if (evaluationMessage?.role === "tool")
      expect(evaluationMessage.output).toMatchObject({
        ok: true,
        output: { failures: expect.arrayContaining([expect.objectContaining({ code: "feedback_unverified" })]) },
      })
  })

  it("does not reuse a feedback verdict when the scoped before-plan evidence changes", async () => {
    const base = passingCandidate()
    const candidate = structuredClone(base)
    candidate.grid.Wed["home-lunch"] = cell("poha", ["rice"], "home-lunch")
    const feedback = {
      id: "tg-replace-lunch",
      text: "Replace Wednesday home lunch paratha with poha",
      target: { kind: "cell" as const, day: "Wed", slot: "home-lunch" },
      scope: { day: "Wed", slot: "home-lunch" },
    }
    const revisionContext = contextWithCandidateDefinitions(
      context({
        request: { kind: "revision", text: feedback.text },
        feedbackItems: [feedback],
        recentPlan: base.grid,
        feedbackReferencePlan: structuredClone(base.grid),
      }),
      candidate,
    )
    let decisionCalls = 0
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        decisionCalls += 1
        const question = questions.feedback_0
        const instructions = question?.type === "noul" ? question.instructions : undefined
        const changes =
          instructions && typeof instructions !== "string"
            ? (instructions.beforeAfter as { before: { dish: string } | null; after: { dish: string } | null }[])
            : []
        const supported = changes.some(({ before, after }) => before?.dish === "paratha" && after?.dish === "poha")
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              { type: "noul" as const, noul: id === "feedback_0" && !supported ? 0.01 : 0.99 },
            ]),
          ),
          usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.005 },
        }
      },
    }
    let providerTurns = 0
    const clarification = clarifyResponse({
      message: "The before-plan changed, so I can no longer verify that request.",
      reasonCodes: ["unaddressed_feedback"],
      interaction: { kind: "reply" },
    })
    const provider: ToolProviderClient = {
      generate: vi.fn().mockImplementation(async () => {
        providerTurns += 1
        if (providerTurns === 1) return evaluateResponse(candidate)
        if (providerTurns === 2) {
          revisionContext.feedbackReferencePlan = structuredClone(candidate.grid)
          return proposeResponse(
            proposeInput(candidate, [{ id: feedback.id, text: feedback.text, scope: feedback.scope }]),
          )
        }
        return clarification
      }),
    }
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: feedback.text }], {
      context: revisionContext,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })

    expect(decisionCalls).toBe(2)
    expect(result.terminal?.kind).toBe("needs_clarification")
    expect(result.decisionUsage).toEqual({ inputTokens: 20, outputTokens: 4, costUsd: 0.01 })
  })

  it.each([
    "truthful rationale",
    "bare feedback reference",
    "malformed current-week rules with a bare claim",
    "malformed current-week rules with a typed claim",
  ] as const)("checks cited outcome rationales through the revision proposal tool (%s)", async (rationaleCase) => {
    const candidate = passingCandidate()
    const feedback = {
      id: "tg-rationale",
      text: "Keep Monday home lunch as planned and explain why a paneer paratha swap was impractical",
      target: { kind: "cell" as const, day: "Mon", slot: "home-lunch" },
      scope: { day: "Mon", slot: "home-lunch" },
    }
    const policy = {
      id: "avoid-paneer-rationale",
      label: "Avoid paneer",
      scope: "current_week" as const,
      value: "Avoid paneer in household meals.",
    }
    const typedClaim = rationaleCase === "malformed current-week rules with a typed claim"
    const malformedRules = rationaleCase.startsWith("malformed current-week")
    const policyWithRules = malformedRules
      ? ({
          ...policy,
          rules: [
            null,
            {
              id: "avoid",
              type: "free-form",
              instruction: policy.value,
              onFailure: "warn",
              onUncertainty: "warn",
              onTradeOff: "warn",
            },
          ],
        } as unknown as typeof policy)
      : policy
    const claimId = typedClaim ? `${policy.id}/avoid` : policy.id
    const rationale =
      rationaleCase === "bare feedback reference"
        ? "tg-rationale"
        : "tg-rationale: kept paratha because paneer is unavailable this week."
    candidate.policyOutcomes[claimId] = { outcome: "trade-off", rationale }
    const revisionContext = contextWithCandidateDefinitions(
      context({
        request: { kind: "revision", text: feedback.text },
        feedbackItems: [feedback],
        recentPlan: structuredClone(candidate.grid),
        feedbackReferencePlan: structuredClone(candidate.grid),
        customPolicies: [policyWithRules],
        weeklyInventory: { items: [{ name: "paneer", status: "unavailable" as const }], notes: [] },
        profile: { ...context().profile, dietaryExclusions: ["paneer"] },
      }),
      candidate,
    )
    let capturedFeedback: unknown
    let capturedQuestionIds: string[] = []
    let decisionCalls = 0
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        decisionCalls += 1
        capturedQuestionIds = Object.keys(questions)
        const question = questions.feedback_0
        if (question?.type === "noul") capturedFeedback = question.instructions
        const instructions =
          question?.type === "noul" && typeof question.instructions !== "string" ? question.instructions : undefined
        const citedOutcomes = instructions?.citedOutcomes as { policy: string; rationale: string }[] | undefined
        const inventory = instructions?.weeklyInventory as { items: { name: string; status: string }[] } | undefined
        const planChanges = instructions?.beforeAfter as
          | { before: { dish: string } | null; after: { dish: string } | null }[]
          | undefined
        const explained =
          citedOutcomes?.some(
            (entry) =>
              entry.policy.includes("Avoid paneer") && entry.rationale.includes("because paneer is unavailable"),
          ) === true &&
          inventory?.items.some((item) => item.name === "paneer" && item.status === "unavailable") === true &&
          !Object.keys(questions).some((id) => id.startsWith("persistent_policy_")) &&
          planChanges?.some(({ before, after }) => before?.dish === "paratha" && after?.dish === "paratha") === true
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              { type: "noul" as const, noul: id === "feedback_0" && !explained ? 0.01 : 0.99 },
            ]),
          ),
          usage: { inputTokens: 8, outputTokens: 2, costUsd: 0.003 },
        }
      },
    }
    const responses = [
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate, [{ id: feedback.id, text: feedback.text, scope: feedback.scope }])),
    ]
    if (rationaleCase === "bare feedback reference")
      responses.push(
        clarifyResponse({
          message: "Please provide a useful reason for keeping the current lunch.",
          reasonCodes: ["unaddressed_feedback"],
          interaction: { kind: "reply" },
        }),
      )
    const result = await runMealPlanningAgentSession(
      providerWith(...responses),
      [{ role: "user", text: feedback.text }],
      { context: revisionContext, easyBuyClassifier: createEasyBuyClassifier(decisions) },
    )

    expect(capturedFeedback).toMatchObject({
      feedback: feedback.text,
      beforeAfter: [
        expect.objectContaining({
          day: "Mon",
          slot: "home-lunch",
          before: expect.objectContaining({ dish: "paratha" }),
          after: expect.objectContaining({ dish: "paratha" }),
        }),
      ],
      citedOutcomes: [
        expect.objectContaining({
          policyId: claimId,
          policy: policy.value,
          outcome: "trade-off",
          rationale,
        }),
      ],
    })
    expect(decisionCalls).toBe(1)
    expect(capturedQuestionIds).not.toContain("persistent_policy_0")
    expect(result.terminal?.kind).toBe(
      rationaleCase === "bare feedback reference" ? "needs_clarification" : "propose_plan",
    )
    if (rationaleCase === "bare feedback reference") {
      const proposalMessage = result.messages.find(
        (message) => message.role === "tool" && message.name === "propose_plan",
      )
      if (proposalMessage?.role === "tool")
        expect(proposalMessage.output).toMatchObject({
          ok: false,
          category: "invalid-state",
          rejectionCodes: ["unaddressed_feedback"],
        })
    }
  })

  it.each([
    "already listed",
    "newly added",
    "equivalent ingredient spelling",
  ] as const)("checks shopping-list feedback against reviewed and final lists (%s)", async (listCase) => {
    const alreadyListed = listCase === "already listed"
    const equivalentSpelling = listCase === "equivalent ingredient spelling"
    const noNewItems = alreadyListed || equivalentSpelling
    const finalEasyBuy = equivalentSpelling ? "tomato" : "spinach"
    const reviewedEasyBuy = equivalentSpelling ? "tomatoes" : "spinach"
    const base = passingCandidate()
    if (noNewItems)
      base.grid.Wed["home-lunch"] = cell("paratha", ["rice", equivalentSpelling ? "tomatoes" : "spinach"], "home-lunch")
    const candidate = structuredClone(base)
    candidate.grid.Wed["home-lunch"] = cell("poha", ["rice", equivalentSpelling ? "tomato" : "spinach"], "home-lunch")
    const feedback = {
      id: "tg-empty-shopping-list",
      text: "Replace Wednesday home lunch with poha without adding any shopping-list items",
      target: { kind: "cell" as const, day: "Wed", slot: "home-lunch" },
      scope: { day: "Wed", slot: "home-lunch" },
    }
    const revisionContext = contextWithCandidateDefinitions(
      context({
        request: { kind: "revision", text: feedback.text },
        feedbackItems: [feedback],
        recentPlan: base.grid,
        feedbackReferencePlan: base.grid,
        feedbackReferenceEasyBuys: noNewItems ? [reviewedEasyBuy] : [],
        profile: { ...context().profile, pantryBaseline: ["wheat flour", "rice"] },
      }),
      candidate,
    )
    let capturedEasyBuys: unknown
    let capturedReviewedEasyBuys: unknown
    let capturedAddedEasyBuys: unknown
    let capturedQuestionIds: string[] = []
    const decisions: DecisionsClient = {
      async decide({ questions }) {
        capturedQuestionIds = Object.keys(questions)
        const question = questions.feedback_0
        const feedbackInstructions =
          question?.type === "noul" && typeof question.instructions !== "string" ? question.instructions : undefined
        capturedEasyBuys = feedbackInstructions?.easyBuys
        capturedReviewedEasyBuys = feedbackInstructions?.reviewedEasyBuys
        capturedAddedEasyBuys = feedbackInstructions?.addedEasyBuys
        const noNewShoppingItems = Array.isArray(capturedAddedEasyBuys) && capturedAddedEasyBuys.length === 0
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              { type: "noul" as const, noul: id === "feedback_0" && !noNewShoppingItems ? 0.01 : 0.99 },
            ]),
          ),
          usage: { inputTokens: 9, outputTokens: 2, costUsd: 0.003 },
        }
      },
    }
    const responses = [
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate, [{ id: feedback.id, text: feedback.text, scope: feedback.scope }])),
    ]
    if (!noNewItems)
      responses.push(
        clarifyResponse({
          message: "This revision adds spinach to the shopping list. Please choose a meal that needs no new items.",
          reasonCodes: ["unaddressed_feedback"],
          interaction: { kind: "reply" },
        }),
      )
    const provider = providerWith(...responses)
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: feedback.text }], {
      context: revisionContext,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })

    expect(capturedEasyBuys).toEqual([finalEasyBuy])
    expect(capturedReviewedEasyBuys).toEqual(noNewItems ? [reviewedEasyBuy] : [])
    expect(capturedAddedEasyBuys).toEqual(noNewItems ? [] : [finalEasyBuy])
    expect(capturedQuestionIds).toContain("easy_buy_0")
    expect(capturedQuestionIds).toContain("feedback_0")
    expect(result.terminal?.kind).toBe(noNewItems ? "propose_plan" : "needs_clarification")
    if (!noNewItems) {
      const proposalMessage = result.messages.find(
        (message) => message.role === "tool" && message.name === "propose_plan",
      )
      if (proposalMessage?.role === "tool")
        expect(proposalMessage.output).toMatchObject({
          ok: false,
          category: "invalid-state",
          rejectionCodes: ["unaddressed_feedback"],
        })
    } else if (result.terminal?.kind === "propose_plan") {
      expect(result.terminal.candidate.easyBuys).toEqual([finalEasyBuy])
    }
  })

  it("retries unavailable easy-buy and scoped feedback answers while retaining a valid policy", async () => {
    const candidate = passingCandidate()
    candidate.grid.Wed["home-lunch"] = cell("poha", ["rice", "spinach"], "home-lunch")
    candidate.easyBuys = ["spinach"]
    candidate.policyOutcomes.simple = { outcome: "satisfied", rationale: "Done." }
    const feedback = { id: "shopping", text: "Keep spinach on the list", scope: { day: "Wed", slot: "home-lunch" } }
    const base = passingCandidate()
    const ctx = contextWithCandidateDefinitions(
      context({
        request: { kind: "revision", text: feedback.text },
        feedbackItems: [feedback],
        recentPlan: base.grid,
        feedbackReferencePlan: base.grid,
        feedbackReferenceEasyBuys: ["spinach"],
        customPolicies: [{ id: "simple", label: "Simple", scope: "persistent", value: "Keep meals simple." }],
        profile: { ...context().profile, pantryBaseline: ["wheat flour", "rice"] },
      }),
      candidate,
    )
    const decisions = policyDecisions(0.99)
    const decide = vi.mocked(decisions.decide)
    decide.mockImplementationOnce(async ({ questions }) => {
      const answers = policyDecisionAnswers(questions, 0.99)
      answers.easy_buy_0 = { type: "noul", noul: Number.NaN }
      delete answers.feedback_0
      return {
        id: "partial",
        model: "decisions",
        provider: "OpenAI",
        answers,
        usage: { inputTokens: 1, outputTokens: 0, costUsd: 0 },
      }
    })
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluateResponse(candidate),
        evaluateResponse(candidate),
        clarifyResponse({ message: "Clarify", reasonCodes: ["unaddressed_feedback"], interaction: { kind: "reply" } }),
      ),
      [{ role: "user", text: feedback.text }],
      { context: ctx, easyBuyClassifier: createEasyBuyClassifier(decisions) },
    )
    expect(decide).toHaveBeenCalledTimes(2)
    expect(Object.keys(decide.mock.calls[1][0].questions)).toEqual(["easy_buy_0", "feedback_0"])
    const evaluations = result.messages.filter(
      (message) => message.role === "tool" && message.name === "evaluate_meal_plan",
    )
    expect(evaluations[0]).toMatchObject({ output: { output: { pass: false } } })
    expect(evaluations[1]).toMatchObject({ output: { output: { pass: true } } })
    expect(result.terminal?.kind).toBe("needs_clarification")
  })

  it("rejects propose_plan when a submitted feedback item alters the authoritative item", async () => {
    const raw = [{ id: "tg-1", text: "Wed lunch: too oily" }]
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse(proposeInput(passingCandidate(), [{ id: "tg-1", text: "rewritten: change dinner" }])),
      clarifyResponse({
        message: "Which meal should change?",
        reasonCodes: ["missing_slot"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "less oily" }], {
      context: context({ request: { kind: "revision", text: "less oily" }, feedbackItems: raw }),
    })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "propose_plan", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal?.kind).toBe("needs_clarification")
  })

  it("rejects a model-added cell scope for authoritative plan-wide feedback", async () => {
    const raw = [{ id: "tg-1", text: "Move Monday lunch to Tuesday", target: { kind: "plan" as const } }]
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse(
        proposeInput(passingCandidate(), [
          { id: "tg-1", text: raw[0].text, scope: { day: "Mon", slot: "home-lunch" } },
        ]),
      ),
      clarifyResponse({
        message: "Please confirm which lunch should move.",
        reasonCodes: [],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: raw[0].text }], {
      context: context({ request: { kind: "revision", text: raw[0].text }, feedbackItems: raw }),
    })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "propose_plan", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal).toMatchObject({ kind: "needs_clarification" })
  })

  it("rejects a model that widens an authoritative Mini App cell scope", async () => {
    const raw = [
      {
        id: "mini-1",
        text: "Use poha instead",
        target: { kind: "cell" as const, day: "Mon", slot: "breakfast" },
        scope: { day: "Mon", slot: "breakfast" },
      },
    ]
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse(
        proposeInput(passingCandidate(), [
          { id: "mini-1", text: raw[0].text, scope: { day: "Tue", slot: "breakfast" } },
        ]),
      ),
      clarifyResponse({
        message: "Please confirm the requested change.",
        reasonCodes: [],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: raw[0].text }], {
      context: context({ request: { kind: "revision", text: raw[0].text }, feedbackItems: raw }),
    })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "propose_plan", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal).toMatchObject({ kind: "needs_clarification" })
  })

  it("accepts a concrete plan-wide move through both evaluation and proposal", async () => {
    const base = passingCandidate()
    base.grid.Mon["school-lunch"] = cell("tomato rice", ["rice"], "school-lunch")
    base.grid.Mon["home-lunch"] = cell("bhindi fry", ["rice"], "home-lunch")
    base.grid.Tue["school-lunch"] = cell("aloo paratha", ["rice"], "school-lunch")
    base.grid.Tue["home-lunch"] = cell("pumpkin subzi", ["rice"], "home-lunch")
    const candidate = structuredClone(base)
    candidate.grid.Mon["school-lunch"] = cell("aloo paratha", ["rice"], "school-lunch")
    candidate.grid.Mon["home-lunch"] = cell("pumpkin subzi", ["rice"], "home-lunch")
    candidate.grid.Tue["school-lunch"] = cell("tomato rice", ["rice"], "school-lunch")
    candidate.grid.Tue["home-lunch"] = cell("bhindi fry", ["rice"], "home-lunch")
    const feedback = [
      {
        id: "tg-move",
        text: "Replace Monday's lunches with Aloo Paratha and Pumpkin Subzi and move Tomato Rice and Bhindi Fry to Tuesday.",
        target: { kind: "plan" as const },
      },
    ]
    const ctx = contextWithCandidateDefinitions(
      context({
        request: { kind: "revision", text: feedback[0].text },
        recentPlan: base.grid,
        feedbackItems: feedback,
      }),
      candidate,
    )
    const provider = providerWith(
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate, [{ id: feedback[0].id, text: feedback[0].text }])),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: feedback[0].text }], {
      context: ctx,
    })
    expect(result.completed).toBe(true)
    expect(result.terminal).toMatchObject({ kind: "propose_plan", evaluation: { pass: true } })
    expect(provider.generate).toHaveBeenCalledTimes(2)
  })

  it("accepts a revision propose_plan when every raw feedback item is represented", async () => {
    const raw = [{ id: "tg-1", text: "Wed lunch: too oily" }]
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse(proposeInput(passingCandidate(), raw)),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "less oily" }], {
      context: context({ request: { kind: "revision", text: "less oily" }, feedbackItems: raw }),
    })
    expect(result.completed).toBe(true)
    expect(result.terminal).toMatchObject({ kind: "propose_plan" })
    if (result.terminal?.kind === "propose_plan") expect(result.terminal.feedbackItems).toEqual(raw)
  })

  it("accepts a one-cell revision patch without asking the model to reconstruct untouched catalog ids", async () => {
    const base = passingCandidate()
    const raw = [{ id: "tg-1", text: "Use poha on Monday", scope: { day: "Mon", slot: "breakfast" } }]
    const ctx = context({ request: { kind: "revision", text: raw[0].text }, feedbackItems: raw, recentPlan: base.grid })
    const reference = mealSessionReferences(ctx).byId.get("fixture_poha_breakfast")
    if (!reference) throw new Error("missing poha reference")
    const patch = { grid: { Mon: { breakfast: { mealDefinitionId: reference } } } }
    const provider = providerWith(
      evaluatePatchResponse(patch),
      proposeResponse({ candidate: mealPlanSelectionPatchToWire(patch) }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: raw[0].text }], {
      context: ctx,
      revisionBaseCandidate: base,
    })
    expect(result.terminal).toMatchObject({ kind: "propose_plan" })
    if (result.terminal?.kind === "propose_plan") {
      expect(result.terminal.candidate.grid.Mon.breakfast.dish).toBe("poha")
      expect(result.terminal.candidate.grid.Tue.breakfast).toBe(base.grid.Tue.breakfast)
      expect(result.terminal.candidate.easyBuys).toEqual(base.easyBuys)
    }
  })

  it("uses an active plan easy buy for a revision alias and preserves omitted cells", async () => {
    const base = { ...passingCandidate(), easyBuys: ["poha"] }
    const poha = fixtureDefinition("poha", "breakfast", ["flattened rice"])
    const ctx = context({
      request: { kind: "revision", text: "Use poha on Monday" },
      feedbackItems: [{ id: "tg-1", text: "Use poha on Monday", scope: { day: "Mon", slot: "breakfast" } }],
      recentPlan: base.grid,
      profile: {
        ...context().profile,
        mealDefinitions: [...FIXTURE_DEFINITIONS.filter((item) => item.id !== poha.id), poha],
      },
    })
    const reference = mealSessionReferences(ctx).byId.get(poha.id)
    if (!reference) throw new Error("missing poha reference")
    const patch = {
      grid: { Mon: { breakfast: { mealDefinitionId: reference, ingredientAliasesUsed: { poha: "flattened rice" } } } },
    }
    const provider = providerWith(
      evaluatePatchResponse(patch),
      proposeResponse({ candidate: mealPlanSelectionPatchToWire(patch) }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "Use poha on Monday" }], {
      context: ctx,
      revisionBaseCandidate: base,
      easyBuyClassifier: createEasyBuyClassifier(feedbackDecisions().client),
    })
    expect(result.terminal).toMatchObject({ kind: "propose_plan" })
    if (result.terminal?.kind === "propose_plan") {
      expect(result.terminal.candidate.grid.Mon.breakfast.items).toEqual(["poha"])
      expect(result.terminal.candidate.grid.Tue.breakfast).toEqual(base.grid.Tue.breakfast)
      expect(result.terminal.candidate.easyBuys).toEqual(["poha"])
    }
  })

  it("evaluates a scoped authoritative feedback item even when the model omits it from the submission", async () => {
    const raw = [
      { id: "tg-A", text: "Wed lunch: prefer poha", scope: { day: "Wed", slot: "home-lunch" as const } },
      { id: "tg-B", text: "Wed snack: add banana", scope: { day: "Wed", slot: "snack1" as const } },
    ]
    const recentPlan = gridWith("Wed", "home-lunch", cell("khichdi", ["rice"], "home-lunch"))
    recentPlan.Wed.snack1 = cell("khichdi", ["rice"], "snack1")
    const candidate = gridWith("Wed", "home-lunch", cell("poha", ["rice"], "home-lunch"))
    candidate.Wed.snack1 = cell("banana", ["banana"], "snack1")
    const submission = {
      grid: candidate,
      easyBuys: [] as string[],
      policyOutcomes: { "household-rule": { outcome: "satisfied", rationale: "tg-A tg-B" } },
    }
    // The model submits only B; A is dropped from feedbackItems yet its target
    // cell (Wed home-lunch) is changed and its id appears in a rationale. The
    // evaluator must still see A so that cell change is recognized as scoped.
    const provider = providerWith(evaluateResponse(submission), proposeResponse(proposeInput(submission, [raw[1]])))
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "make these two changes" }], {
      context: context({
        request: { kind: "revision", text: "make these two changes" },
        feedbackItems: raw,
        recentPlan,
        profile: {
          ...context().profile,
          dishRepertoire: ["paratha", "poha", "banana"],
          pantryBaseline: ["wheat flour", "rice", "banana"],
        },
        customPolicies: [{ id: "household-rule", label: "Household rule", scope: "current_week", value: "" }],
      }),
    })
    expect(result.completed).toBe(true)
    expect(result.terminal?.kind).toBe("propose_plan")
  })

  it("never exposes opaque feedback ids in a clarification message", async () => {
    const provider = providerWith(
      clarifyResponse({
        message: "Please confirm the tg-1 request",
        reasonCodes: ["missing_slot"],
        interaction: { kind: "reply" },
      }),
      clarifyResponse({
        message: "Please confirm the Wednesday lunch change",
        reasonCodes: ["missing_slot"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "less oily" }], {
      context: context({
        request: { kind: "revision", text: "less oily" },
        feedbackItems: [{ id: "tg-1", text: "Wed lunch: too oily" }],
      }),
    })
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "needs_clarification", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal).toMatchObject({ kind: "needs_clarification" })
  })

  it("requires a terminal tool after a successful evaluation", async () => {
    const provider = providerWith(
      evaluateResponse(passingCandidate()),
      proposeResponse(proposeInput(passingCandidate())),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: "plan" }], { context: context() })
    expect(result.completed).toBe(true)
    expect(result.providerTurns).toBe(2)
    expect(result.toolExecutions).toEqual([
      { tool: "evaluate_meal_plan", outcome: "succeeded" },
      { tool: "propose_plan", outcome: "succeeded" },
    ])
    expect(result.terminal).toMatchObject({ kind: "propose_plan" })
    const generate = vi.mocked(provider.generate)
    expect(generate.mock.calls[1]?.[0].tools.map((tool) => tool.name)).toEqual(["propose_plan", "needs_clarification"])
    const propose = generate.mock.calls[1]?.[0].tools.find((tool) => tool.name === "propose_plan")
    expect(propose && strictToolDeclaration(propose).strict).toBe(true)
    expect(generate.mock.calls[1]?.[0].messages).toContainEqual(
      expect.objectContaining({ role: "user", text: expect.stringContaining("Evaluation passed") }),
    )
  })

  it("uses strict, map-free provider contracts while retaining map-shaped candidates internally", () => {
    const declaration = strictToolDeclaration(createEvaluateMealPlanTool(context()))
    expect(declaration.strict).toBe(true)
    const parameters = declaration.parameters as {
      properties: {
        days: { type: string; items: { properties: Record<string, unknown> } }
        policyOutcomes: { type: string }
      }
    }
    expect(parameters.properties.days.type).toBe("array")
    expect(parameters.properties.days.items.properties).toHaveProperty("cells")
    expect(parameters.properties.policyOutcomes.type).toBe("array")

    const internal = selectionCandidate(passingCandidate())
    expect(mealPlanSelectionCandidateToWire(internal).days[0]).toMatchObject({
      day: "Mon",
      cells: expect.arrayContaining([expect.objectContaining({ slot: "breakfast" })]),
    })
  })

  it("rejects duplicate and unknown map keys at the provider boundary", () => {
    const wire = mealPlanSelectionCandidateToWire(selectionCandidate(passingCandidate()))
    const firstDay = wire.days.at(0)
    if (!firstDay) throw new Error("expected fixture days")
    expect(() => mealPlanSelectionCandidateFromWire({ ...wire, days: [...wire.days, firstDay] }, [])).toThrow(
      "duplicate day",
    )
    expect(() =>
      mealPlanSelectionCandidateFromWire(
        { ...wire, policyOutcomes: [{ policyId: "not-in-context", outcome: "satisfied", rationale: "nope" }] },
        [],
      ),
    ).toThrow("unknown policy")
  })

  it("accepts individual free-form claims and rejects structured or duplicate claims", () => {
    const policy = {
      id: "custom",
      label: "Custom",
      scope: "persistent" as const,
      value: "Reference",
      rules: [
        {
          id: "limit",
          type: "structured" as const,
          evaluator: "weekly-dish-limit-v1" as const,
          parameters: { maxAppearances: 2 },
          onFailure: "block" as const,
          onUncertainty: "block" as const,
        },
        {
          id: "free",
          type: "free-form" as const,
          instruction: "Prefer variety",
          onFailure: "block" as const,
          onUncertainty: "warn" as const,
          onTradeOff: "warn" as const,
        },
      ],
    }
    const wire = mealPlanSelectionCandidateToWire(selectionCandidate(passingCandidate()))
    const claim = { policyId: "custom", ruleId: "free", outcome: "satisfied" as const, rationale: "ok" }
    expect(mealPlanSelectionCandidateFromWire({ ...wire, policyOutcomes: [claim] }, [policy]).policyOutcomes).toEqual({
      "custom/free": { outcome: "satisfied", rationale: "ok" },
    })
    expect(() =>
      mealPlanSelectionCandidateFromWire({ ...wire, policyOutcomes: [{ ...claim, ruleId: "limit" }] }, [policy]),
    ).toThrow("structured")
    expect(() => mealPlanSelectionCandidateFromWire({ ...wire, policyOutcomes: [claim, claim] }, [policy])).toThrow(
      "duplicate",
    )
  })

  it("keeps the planning prompt policy-agnostic (no hardcoded custom-policy ids)", () => {
    for (const id of [
      "snack-policy",
      "ingredient-naming",
      "relevant-variety",
      "nutrition-target-fruit",
      "nutrition-target-nuts",
      "school-rule",
      "cheat-day",
    ]) {
      expect(MEAL_PLANNING_AGENT_PROMPT, `${id} must not be hardcoded`).not.toContain(id)
    }
    expect(MEAL_PLANNING_AGENT_PROMPT).toContain("do not apply a general health preference")
  })

  it("accepts a catalog-approved sweet weekday snack in a revision without rechecking stale Friday rationale", async () => {
    const policies = [
      {
        id: "snack-policy",
        label: "Snack policy",
        scope: "persistent" as const,
        value: "School snacks should usually be dry, quick to pack, and not cooked that morning.",
      },
      {
        id: "nutrition-target-fruit",
        label: "Nutrition target",
        scope: "persistent" as const,
        value: "Pack fruit in exactly three snacks each week.",
      },
      {
        id: "nutrition-target-nuts",
        label: "Nutrition target",
        scope: "persistent" as const,
        value: "Include nuts or dry fruits regularly.",
      },
      {
        id: "school-rule",
        label: "School rule",
        scope: "persistent" as const,
        value: "Avoid biscuits, chips, and junk food in packed meals.",
      },
      {
        id: "cheat-day",
        label: "Friday cheat day",
        scope: "persistent" as const,
        value:
          "The household may plan one special treat on Friday (e.g., a sweeter breakfast, a richer dish, or a dessert). The treat never relaxes hard dietary exclusions, vegetarian school meals, the dry/packable snack rule, the school rule against biscuits/chips/junk in packed meals, the morning cook budget, or the prior-night-prep rules.",
      },
    ]
    const base = passingCandidate()
    base.policyOutcomes = Object.fromEntries(
      policies.map((policy) => [
        policy.id,
        {
          outcome: "satisfied" as const,
          rationale:
            policy.id === "cheat-day"
              ? "Friday's treat remains optional. The rest of the week stayed healthy and nutritious."
              : "The configured policy is satisfied.",
        },
      ]),
    )
    const feedback = [
      { id: "tg-sweet-snack", text: "Add a banana to Monday's snack", scope: { day: "Mon", slot: "snack1" } },
    ]
    const ctx = contextWithCandidateDefinitions(
      context({
        request: { kind: "revision", text: feedback[0].text },
        feedbackItems: feedback,
        recentPlan: base.grid,
        feedbackReferencePlan: base.grid,
        customPolicies: policies,
        weeklyInventory: { items: [{ name: "banana", status: "available" }], notes: [] },
      }),
      base,
    )
    ctx.profile.mealDefinitions = FIXTURE_DEFINITIONS
    const bananaReference = mealSessionReferences(ctx).byId.get("fixture_banana_snack1")
    if (!bananaReference) throw new Error("missing catalog-approved banana snack reference")
    const patch = { grid: { Mon: { snack1: { mealDefinitionId: bananaReference } } } }
    let capturedQuestions: Record<string, { type: string; instructions: unknown; criteria: unknown }> = {}
    let capturedPolicyEvidence: Record<string, { policyId: string }> = {}
    const decisions: DecisionsClient = {
      async decide({ questions, state }) {
        capturedQuestions = questions as typeof capturedQuestions
        capturedPolicyEvidence = (state as { policyEvidence?: typeof capturedPolicyEvidence }).policyEvidence ?? {}
        return {
          id: "gen",
          model: "openai/gpt-6-luna-decisions",
          provider: "OpenAI",
          answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul" as const, noul: 0.99 }])),
          usage: { inputTokens: 8, outputTokens: 2, costUsd: 0.003 },
        }
      },
    }
    const provider = providerWith(
      evaluatePatchResponse(patch),
      proposePatchResponse(patch),
      clarifyResponse({
        message: "Please revise the plan.",
        reasonCodes: ["unaddressed_feedback"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: feedback[0].text }], {
      context: ctx,
      revisionBaseCandidate: base,
      easyBuyClassifier: createEasyBuyClassifier(decisions),
    })

    expect(result.terminal).toMatchObject({ kind: "propose_plan", evaluation: { pass: true } })
    if (result.terminal?.kind === "propose_plan") {
      expect(result.terminal.candidate.grid.Mon.snack1.dish).toBe("banana")
      expect(result.terminal.candidate.policyOutcomes["cheat-day"]?.rationale).toBe(
        "Friday's treat remains optional. The rest of the week stayed healthy and nutritious.",
      )
    }
    for (const policyId of [
      "snack-policy",
      "nutrition-target-fruit",
      "nutrition-target-nuts",
      "school-rule",
      "cheat-day",
    ])
      expect(
        Object.entries(capturedPolicyEvidence).some(
          ([id, evidence]) => evidence.policyId === policyId && capturedQuestions[id]?.type === "noul",
        ),
      ).toBe(true)
    const fridayEntry = Object.entries(capturedPolicyEvidence).find(([, evidence]) => evidence.policyId === "cheat-day")
    if (!fridayEntry) throw new Error("missing Friday policy evidence")
    const [fridayId, fridayEvidence] = fridayEntry
    expect(fridayEvidence).toMatchObject({
      rationale: "Friday's treat remains optional. The rest of the week stayed healthy and nutritious.",
      policy: policies.find((policy) => policy.id === "cheat-day")?.value,
    })
    const fridayCheck = capturedQuestions[fridayId]
    expect(fridayCheck?.instructions).toContain("Ignore rationale claims unrelated to the current policy")
    expect(fridayCheck?.criteria).toMatchObject({
      false: expect.stringContaining("Do not reject for unrelated or stale rationale claims"),
    })
  })

  it.each([
    "hard exclusion",
    "dry/quick policy",
  ] as const)("still blocks a violating revision proposal (%s)", async (violation) => {
    const policies = [
      {
        id: "snack-policy",
        label: "Snack policy",
        scope: "persistent" as const,
        value: "School snacks should usually be dry, quick to pack, and not cooked that morning.",
      },
      {
        id: "cheat-day",
        label: "Friday cheat day",
        scope: "persistent" as const,
        value: "The household may plan one special treat on Friday.",
      },
    ]
    const base = passingCandidate()
    base.policyOutcomes = Object.fromEntries(
      policies.map((policy) => [policy.id, { outcome: "satisfied" as const, rationale: "The policy is satisfied." }]),
    )
    const feedback = [
      { id: "tg-banana", text: "Add a banana to Monday's snack", scope: { day: "Mon", slot: "snack1" } },
    ]
    const profile = {
      ...context().profile,
      ...(violation === "hard exclusion"
        ? { dietaryExclusions: ["banana"] }
        : {
            mealDefinitions: FIXTURE_DEFINITIONS.map((meal) =>
              meal.id === "fixture_banana_snack1" ? fixtureDefinition("banana", "snack1", ["banana"], 5) : meal,
            ),
          }),
    }
    const baseContext = context({
      request: { kind: "revision", text: feedback[0].text },
      feedbackItems: feedback,
      recentPlan: base.grid,
      feedbackReferencePlan: base.grid,
      customPolicies: policies,
      profile,
      weeklyInventory: { items: [{ name: "banana", status: "available" }], notes: [] },
    })
    const ctx = {
      ...baseContext,
      schedule: {
        ...baseContext.schedule,
        slots: baseContext.schedule.slots.map((slot) => (slot.id === "snack1" ? { ...slot, maxCookMinutes: 5 } : slot)),
      },
    }
    const bananaReference = mealSessionReferences(ctx).byId.get("fixture_banana_snack1")
    if (!bananaReference) throw new Error("missing catalog-approved banana snack reference")
    const patch = { grid: { Mon: { snack1: { mealDefinitionId: bananaReference } } } }
    const decisions = violation === "dry/quick policy" ? policyDecisions(0.01, "Mon snack1") : policyDecisions(0.99)
    const result = await runMealPlanningAgentSession(
      providerWith(
        evaluatePatchResponse(patch),
        proposePatchResponse(patch),
        clarifyResponse({
          message: "Please revise the snack choice.",
          reasonCodes: [
            violation === "hard exclusion" ? "hard_exclusion" : "persistent_policy_outcome_unsubstantiated",
          ],
          interaction: { kind: "reply" },
        }),
      ),
      [{ role: "user", text: feedback[0].text }],
      {
        context: ctx,
        revisionBaseCandidate: base,
        easyBuyClassifier: createEasyBuyClassifier(decisions),
      },
    )
    const rejected = result.toolExecutions.some(
      (execution) => execution.tool === "propose_plan" && execution.outcome === "failed",
    )
    expect(rejected).toBe(true)
    expect(result.terminal).toMatchObject({ kind: "needs_clarification" })
  })

  it("uses the authoritative context inventory rather than a terminal echo", async () => {
    const supplied = {
      items: [
        { name: "beans", status: "available" as const },
        { name: "carrots", status: "available" as const },
      ],
      notes: [],
    }
    const ctx = context({
      weeklyInventory: supplied,
      profile: { ...context().profile, dishRepertoire: ["paratha", "rice and beans"] },
      request: { kind: "initial_plan", text: "I have beans, carrots, bottle gourd, peas, bananas and apples." },
    })
    const candidate = {
      ...passingCandidate(),
      grid: gridWith("Mon", "home-lunch", cell("rice and beans", ["rice", "beans"], "home-lunch")),
      easyBuys: ["beans", "carrots"],
    }
    const provider = providerWith(evaluateResponse(candidate), proposeResponse(proposeInput(candidate)))
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: ctx.request.text }], {
      context: ctx,
    })
    expect(result.completed).toBe(true)
    if (result.terminal?.kind === "propose_plan")
      expect(result.terminal.weeklyInventory.items.map((item) => item.name)).toEqual(
        expect.arrayContaining(["beans", "carrots"]),
      )
  })

  it("rejects a proposal that resolves conflicting feedback by violating a hard exclusion", async () => {
    const ctx = context({
      profile: {
        ...context().profile,
        dishRepertoire: ["paratha", "paneer paratha"],
        dietaryExclusions: ["paneer"],
        pantryBaseline: [...context().profile.pantryBaseline, "paneer"],
      },
      request: { kind: "revision", text: "No dairy, but make lunch paneer" },
      feedbackItems: [{ id: "tg-1", text: "Make lunch paneer" }],
    })
    const candidate = {
      ...passingCandidate(),
      grid: gridWith("Mon", "school-lunch", cell("paneer paratha", ["wheat flour", "paneer"], "school-lunch")),
    }
    const provider = providerWith(
      evaluateResponse(candidate),
      proposeResponse(proposeInput(candidate, ctx.feedbackItems)),
      clarifyResponse({
        message: "Paneer is excluded this week — should lunch stay dairy-free?",
        reasonCodes: ["hard_exclusion"],
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: ctx.request.text }], {
      context: ctx,
    })
    expect(result.completed).toBe(true)
    expect(result.toolExecutions).toContainEqual(
      expect.objectContaining({ tool: "propose_plan", outcome: "failed", failureCategory: "invalid-state" }),
    )
    expect(result.terminal).toMatchObject({ kind: "needs_clarification", reasonCodes: ["hard_exclusion"] })
  })

  it("accepts a revision that declares a mid-week holiday and drops that day without a missing_slot", async () => {
    const ctx = context({
      request: { kind: "revision", text: "Tomorrow is a holiday" },
      weeklyExceptions: { items: [{ kind: "school_closed", appliesTo: { day: "Wed" }, instruction: "Holiday" }] },
    })
    const grid: MealGrid = {}
    for (const day of DAYS) {
      if (day === "Wed") continue
      grid[day] = {}
      for (const slot of Object.keys(SLOT_COOK)) {
        grid[day][slot] = cell(
          "paratha",
          slot === "school-lunch" || slot === "home-lunch" ? ["rice"] : ["wheat flour"],
          slot,
        )
      }
    }
    const candidate = { grid, easyBuys: [], policyOutcomes: {} }
    const provider = providerWith(evaluateResponse(candidate), proposeResponse(proposeInput(candidate)))
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: ctx.request.text }], {
      context: ctx,
    })
    expect(result.completed).toBe(true)
    if (result.terminal?.kind === "propose_plan")
      expect(result.terminal.evaluation.failures.filter((failure) => failure.day === "Wed")).toEqual([])
  })

  it("accepts a holiday-only week-context update without requiring a meal candidate", async () => {
    const ctx = context({ request: { kind: "revision", text: "Tomorrow is a holiday." } })
    const provider = providerWith(
      updateWeekContextResponse({
        inventoryChanges: [],
        exceptionAdds: [{ kind: "school_closed", appliesTo: { day: "Wed" }, instruction: "Tomorrow is a holiday." }],
        replan: false,
      }),
    )
    const result = await runMealPlanningAgentSession(provider, [{ role: "user", text: ctx.request.text }], {
      context: ctx,
      revisionBaseCandidate: passingCandidate(),
    })
    expect(result.completed).toBe(true)
    expect(result.terminal).toMatchObject({
      kind: "update_week_context",
      update: { replan: false, weeklyExceptions: { items: [{ kind: "school_closed", appliesTo: { day: "Wed" } }] } },
    })
    expect(result.toolNames).toEqual(["update_week_context"])
  })
})

describe("corpus-driven planning loop", () => {
  const scenarios = loadScenarios()

  it.each(
    scenarios.map((scenario) => [scenario.id, scenario] as const),
  )("accepts every passing candidate of %s", async (_id, scenario) => {
    for (const candidate of scenario.candidates.filter((entry) => entry.expect.pass)) {
      const provider = providerWith(
        evaluateResponse(candidate.plan),
        proposeResponse(proposeInput(candidate.plan, scenario.context.feedbackItems)),
      )
      const result = await runMealPlanningAgentSession(
        provider,
        [{ role: "user", text: scenario.context.request.text }],
        { context: contextWithCandidateDefinitions(scenario.context, candidate.plan) },
      )
      expect(result.completed, `${scenario.id}/${candidate.label}`).toBe(true)
      expect(result.terminal?.kind, `${scenario.id}/${candidate.label}`).toBe("propose_plan")
      if (result.terminal?.kind === "propose_plan")
        expect(result.terminal.evaluation.pass, `${scenario.id}/${candidate.label}`).toBe(true)
    }
  })

  it.each(
    scenarios
      .filter((scenario) => scenario.behavior?.expectsClarification)
      .map((scenario) => [scenario.id, scenario] as const),
  )("ends a clarification scenario in needs_clarification with the expected policy outcomes", async (_id, scenario) => {
    const driving = scenario.candidates.find((candidate) => !candidate.expect.pass) ?? scenario.candidates[0]
    if (!driving) throw new Error(`${scenario.id} has no candidate to drive a clarification`)
    const evaluation = evaluateMealPlan(driving.plan, scenario.context)
    const reasonCodes = [...new Set(evaluation.failures.map((failure) => failure.code))]
    if (reasonCodes.length === 0)
      throw new Error(`${scenario.id} needs a failing candidate to drive needs_clarification`)
    const provider = providerWith(
      evaluateResponse(driving.plan),
      clarifyResponse({
        message: "Please clarify before I finalize the plan.",
        reasonCodes,
        interaction: { kind: "reply" },
      }),
    )
    const result = await runMealPlanningAgentSession(
      provider,
      [{ role: "user", text: scenario.context.request.text }],
      { context: contextWithCandidateDefinitions(scenario.context, driving.plan) },
    )
    expect(result.terminal?.kind, scenario.id).toBe("needs_clarification")
    if (result.terminal?.kind === "needs_clarification")
      expect(result.terminal.reasonCodes, scenario.id).toEqual(reasonCodes)
    for (const [key, value] of Object.entries(scenario.behavior?.expectedPolicyOutcomes ?? {})) {
      expect(driving.plan.policyOutcomes[key]?.outcome, `${scenario.id} policy ${key}`).toBe(value)
    }
  })
})
