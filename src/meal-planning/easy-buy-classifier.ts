import type {
  DecisionAnswer,
  DecisionQuestion,
  DecisionsClient,
  DecisionUsage,
} from "../providers/openrouter-decisions"
import { findProhibitedEasyBuys, isKnownOrdinaryEasyBuy } from "./easy-buys"
import type { PolicyOutcomeValue, WeeklyInventory } from "./types"

/** Default probability above which an easy buy is accepted as ordinary; caller-overridable. */
export const DEFAULT_ORDINARY_EASY_BUY_THRESHOLD = 0.8

const MIN_THRESHOLD = 0.5
const CLASSIFICATION_POLICY = `Answer each question using its question-specific criteria and only the supplied item, meal, policy, outcome, feedback, and plan facts. Judge packed-meal questions about the actual meal in its stated slot. Judge feedback from the authoritative request and scoped before-and-after plan evidence; a changed cell alone does not prove the request was satisfied.`

/** One easy buy the classifier judged not ordinary, with a repair-facing detail. */
export interface NonOrdinaryEasyBuy {
  item: string
  detail: string
}

export interface EasyBuyClassification {
  nonOrdinaryEasyBuys: NonOrdinaryEasyBuy[]
  unsuitablePackedMeals: PackedMealClassification[]
  unverifiedPackedMeals: PackedMealClassification[]
  policyOutcomes: PersistentPolicyClassification[]
  unaddressedFeedback: FeedbackClassification[]
  unverifiedFeedback: FeedbackClassification[]
  typedPolicyResults?: TypedPolicyClassification[]
  usage: DecisionUsage
  /** Checks without a usable primary answer, eligible for retry. */
  unavailable?: { easyBuys: string[]; packedMeals: PackedMealCheck[]; feedbackChecks: FeedbackCheck[] }
}

/** Meal and slot facts sent to the semantic packed-food suitability check. */
export interface PackedMealCheck {
  day: string
  slot: string
  dish: string
  ingredients: readonly string[]
  drySlot: boolean
  halfDay?: boolean
}

export interface PackedMealClassification {
  day: string
  slot: string
  dish: string
  detail: string
}

/** A parent reply to a clarification the planning session accepted. */
export interface ClarificationExchange {
  question: string
  answer: string
}

/** A persistent outcome claim and the complete hydrated plan evidence used to judge it. */
export interface PersistentPolicyCheck {
  policyId: string
  ruleId?: string
  claimKey?: string
  onFailure?: "block" | "warn"
  onUncertainty?: "block" | "warn"
  onTradeOff?: "block" | "warn"
  favouriteMarkers?: Record<string, boolean>
  label: string
  value: string
  outcome: "satisfied" | "trade-off" | "needs-clarification"
  rationale: string
  clarificationExchanges?: readonly ClarificationExchange[]
  easyBuys: readonly string[]
  weeklyInventory: WeeklyInventory
  priorWeekPlanCells: readonly {
    day: string
    slot: string
    dish: string
    identity?: string
    ingredients: readonly string[]
    cookMinutes: number
    priorNightPrep: boolean
  }[]
  planCells: readonly {
    day: string
    slot: string
    dish: string
    identity?: string
    ingredients: readonly string[]
    cookMinutes: number
    priorNightPrep: boolean
    morningCookingSlot?: boolean
    packedSlot?: boolean
    packedFood?: { suitable: boolean; dry: boolean }
  }[]
}

export interface TypedPolicyClassification {
  policyId: string
  ruleId: string
  verdict: "supported" | "contradicted" | "uncertain"
  score?: number
}

type PolicyFact = "morning-cooking" | "prior-night-prep" | "prior-week-repeat" | "easy-buy" | "packed-food-not-dry"
type PolicyGap = "dryness-unknown" | "packing-time-unknown"
type PolicyEvidence =
  | ({ detail: string; day?: string; slot?: string } & (
      | { kind: "fact"; reason: PolicyFact }
      | { kind: "gap"; reason: PolicyGap }
    ))
  | { kind: "clarification"; ordinal: number }

export interface PolicyVerificationDiagnostic {
  verdict: "supported" | "contradicted" | "uncertain" | "verifier-error"
  reason:
    | PolicyFact
    | PolicyGap
    | "claim-supported"
    | "claim-contradicted"
    | "parent-clarification"
    | "ambiguous-score"
    | "missing-evidence-choice"
    | "missing-primary-answer"
    | "invalid-primary-answer"
    | "request-failure"
    | "protocol-error"
  score?: number
  choiceConfidence?: number
}

export interface PersistentPolicyClassification extends PolicyVerificationDiagnostic {
  policyId: string
  label: string
  detail: string
  day?: string
  slot?: string
}

/** An authoritative feedback request that could not be semantically verified. */
export interface FeedbackClassification {
  feedbackId: string
  detail: string
}

/** A scoped before-and-after cell change supplied for an authoritative feedback check. */
export interface FeedbackPlanChange {
  day: string
  slot: string
  before: FeedbackPlanCell | null
  after: FeedbackPlanCell | null
}

export interface FeedbackPlanCell {
  dish: string
  ingredients: readonly string[]
  cookMinutes: number
  priorNightPrep: boolean
}

export interface FeedbackCheck {
  feedbackId: string
  text: string
  clarificationExchanges?: readonly ClarificationExchange[]
  scope: { day?: string; slot?: string }
  changes: readonly FeedbackPlanChange[]
  citedOutcomes: readonly FeedbackCitedOutcome[]
  weeklyInventory: WeeklyInventory
  easyBuys: readonly string[]
  reviewedEasyBuys: readonly string[]
  addedEasyBuys: readonly string[]
  removedEasyBuys: readonly string[]
  hasReferenceCells: boolean
  hasCandidateCells: boolean
}

export interface FeedbackCitedOutcome {
  policyId: string
  policyLabel: string
  policy: string
  outcome: PolicyOutcomeValue
  rationale: string
}

export interface EasyBuyClassifier {
  classify(
    easyBuys: readonly string[],
    packedMeals?: readonly PackedMealCheck[],
    persistentPolicies?: readonly PersistentPolicyCheck[],
    feedbackChecks?: readonly FeedbackCheck[],
  ): Promise<EasyBuyClassification>
}

const ZERO_USAGE: DecisionUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
const NO_SPECIFIC_EVIDENCE = "no_specific_evidence"
const POLICY_CLARIFICATION_GUIDANCE =
  "Treat clarificationExchanges as parent-provided context. Use only facts that clearly apply to this policy and the relevant planned meal or scope, including later corrections. Keep these facts separate from the selected meal definition's packing facts. An unrelated or inconclusive reply leaves the evidence gap open."

/** Builds question-local options from the plan, comparison baseline, and accepted replies. */
function policyEvidenceOptions(policy: PersistentPolicyCheck, index: number): ReadonlyMap<string, PolicyEvidence> {
  const options: PolicyEvidence[] = []
  for (const cell of policy.planCells) {
    const location = { day: cell.day, slot: cell.slot }
    const where = `${cell.day} ${cell.slot}`
    if (cell.morningCookingSlot && cell.cookMinutes > 0)
      options.push({
        ...location,
        kind: "fact",
        reason: "morning-cooking",
        detail: `${where} has ${cell.cookMinutes} minutes of planned morning cooking.`,
      })
    if (cell.priorNightPrep)
      options.push({ ...location, kind: "fact", reason: "prior-night-prep", detail: `${where} uses prior-night prep.` })
    if (
      policy.priorWeekPlanCells.some(
        (prior) => prior.day === cell.day && prior.slot === cell.slot && prior.dish === cell.dish,
      )
    )
      options.push({
        ...location,
        kind: "fact",
        reason: "prior-week-repeat",
        detail: `${where} repeats the dish from the same slot last week.`,
      })
    if (cell.packedSlot) {
      if (cell.packedFood?.dry === undefined)
        options.push({
          ...location,
          kind: "gap",
          reason: "dryness-unknown",
          detail: `The plan does not establish whether ${where} is dry when packed.`,
        })
      else if (!cell.packedFood.dry)
        options.push({
          ...location,
          kind: "fact",
          reason: "packed-food-not-dry",
          detail: `The selected meal for ${where} is recorded as non-dry when packed.`,
        })
      options.push({
        ...location,
        kind: "gap",
        reason: "packing-time-unknown",
        detail: `The plan does not establish how long ${where} takes to pack.`,
      })
    }
  }
  for (const item of policy.easyBuys)
    options.push({ kind: "fact", reason: "easy-buy", detail: `The plan lists ${item} as an easy buy.` })
  policy.clarificationExchanges?.forEach((_, exchangeIndex) => {
    options.push({ kind: "clarification", ordinal: exchangeIndex + 1 })
  })
  return new Map(options.map((option, optionIndex) => [`e_${index}_${optionIndex}`, option]))
}

/** Accepts only real probabilities for policy verdicts and diagnostics. */
function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
}

/** Interprets the primary score and a policy-local evidence choice without trusting provider text. */
function classifyPolicyOutcome(
  policy: PersistentPolicyCheck,
  answer: DecisionAnswer | undefined,
  citation: DecisionAnswer | undefined,
  options: ReadonlyMap<string, PolicyEvidence>,
  threshold: number,
): PersistentPolicyClassification {
  const claim = `outcome "${policy.outcome}" for persistent policy "${policy.label}"`
  const base = {
    policyId: policy.policyId,
    label: policy.label,
    ...(citation?.type === "choice" && isProbability(citation.confidence)
      ? { choiceConfidence: citation.confidence }
      : {}),
  }
  if (answer?.type !== "noul" || !isProbability(answer.noul))
    return {
      ...base,
      verdict: "verifier-error",
      reason: answer === undefined ? "missing-primary-answer" : "invalid-primary-answer",
      detail: `${claim} could not be verified because the verifier returned no usable verdict`,
    }
  const score = answer.noul
  const evidence = citation?.type === "choice" ? options.get(citation.choice) : undefined
  if (score >= threshold && evidence?.kind !== "gap")
    return { ...base, score, verdict: "supported", reason: "claim-supported", detail: `${claim} is supported` }

  const negative = score <= 1 - threshold
  if (negative && evidence?.kind === "clarification")
    return {
      ...base,
      score,
      verdict: "contradicted",
      reason: "parent-clarification",
      detail: `${claim} is contradicted by accepted parent clarification ${evidence.ordinal}. Use that reply to revise the plan or the recorded claim.`,
    }
  if (negative && evidence?.kind === "fact")
    return {
      ...base,
      score,
      verdict: "contradicted",
      reason: evidence.reason,
      ...(evidence.day !== undefined ? { day: evidence.day, slot: evidence.slot } : {}),
      detail: `${claim} is contradicted by the hydrated plan. ${evidence.detail}`,
    }
  const gap = evidence?.kind === "gap" ? evidence : undefined
  return {
    ...base,
    score,
    verdict: "uncertain",
    reason: gap?.reason ?? (negative ? "missing-evidence-choice" : "ambiguous-score"),
    ...(gap ? { day: gap.day, slot: gap.slot } : {}),
    detail: `${claim} could not be verified. ${gap?.detail ?? "The verifier could not identify evidence supporting or contradicting the claim."}`,
  }
}

/**
 * Creates a batched semantic classifier for easy buys, packed meals, and
 * persistent-policy outcome claims. Deterministically rejected easy buys are
 * skipped. Policy checks also ask for a server-provided evidence option in the
 * same request so a failed claim can identify the fact or gap behind it.
 */
export function createEasyBuyClassifier(
  decisions: DecisionsClient,
  options: { threshold?: number } = {},
): EasyBuyClassifier {
  const threshold = clampThreshold(options.threshold)
  return {
    async classify(easyBuys, packedMeals = [], persistentPolicies = [], feedbackChecks = []) {
      const deterministic = new Set(findProhibitedEasyBuys(easyBuys))
      const candidates = easyBuys.filter((buy) => !deterministic.has(buy) && !isKnownOrdinaryEasyBuy(buy))
      if (
        candidates.length === 0 &&
        packedMeals.length === 0 &&
        persistentPolicies.length === 0 &&
        feedbackChecks.length === 0
      )
        return {
          nonOrdinaryEasyBuys: [],
          unsuitablePackedMeals: [],
          unverifiedPackedMeals: [],
          policyOutcomes: [],
          unaddressedFeedback: [],
          unverifiedFeedback: [],
          usage: ZERO_USAGE,
        }
      const questions: Record<string, DecisionQuestion> = {}
      candidates.forEach((item, index) => {
        questions[`easy_buy_${index}`] = {
          type: "noul",
          instructions: `Is "${item}" an ordinary grocery item (a staple, all-season produce, or everyday neighborhood-grocery item) rather than a long-shelf or specialty item such as a dry fruit, nut, seed, jaggery, or paneer?`,
          criteria: {
            true: "An ordinary staple, all-season produce, or everyday neighborhood-grocery item.",
            false: "A long-shelf or specialty item such as a dry fruit, nut, seed, jaggery, paneer, or comparable.",
          },
        }
      })
      packedMeals.forEach((meal, index) => {
        questions[`packed_meal_${index}`] = {
          type: "noul",
          instructions: {
            question: `Is the actual meal suitable for this slot in an ordinary school lunchbox? It must travel safely without likely spilling or leaking, be independently edible by hand or ordinary spoon, and require no reheating, cooking, assembly, or special equipment.${meal.drySlot ? " This is a dry slot, so the food must also be dry and spill-resistant." : ""}`,
            dish: meal.dish,
            ingredients: meal.ingredients,
            day: meal.day,
            slot: meal.slot,
            halfDay: meal.halfDay ?? false,
          },
          criteria: {
            true: "The actual meal meets every stated transport, eating, preparation, and slot requirement.",
            false: "The actual meal violates any stated transport, eating, preparation, or slot requirement.",
          },
        }
      })
      const policyEvidence: Record<string, unknown> = {}
      const policyOptions = persistentPolicies.map((policy, index) => {
        if (policy.ruleId) return new Map<string, PolicyEvidence>()
        const questionId = `persistent_policy_${index}`
        policyEvidence[questionId] = {
          policyId: policy.policyId,
          label: policy.label,
          policy: policy.value,
          recordedOutcome: policy.outcome,
          rationale: policy.rationale,
          clarificationExchanges: policy.clarificationExchanges ?? [],
          easyBuys: policy.easyBuys,
          weeklyInventory: policy.weeklyInventory,
          priorWeekPlanCells: policy.priorWeekPlanCells,
          planCells: policy.planCells,
        }
        questions[questionId] = {
          type: "noul",
          instructions: `Use policyEvidence.${questionId} from the shared state. ${POLICY_CLARIFICATION_GUIDANCE} Does the evidence support the recorded claim for this policy? Assess only the requirements in the current policy text. Ignore rationale claims unrelated to the current policy. Respect qualifiers such as usually and stated exceptions. When comparing a repeated snack, match the same weekday and slot. Use an intermediate probability when facts are missing, the policy is ambiguous, or the rationale is the only support.`,
          criteria:
            policy.outcome === "satisfied"
              ? {
                  true: "The plan meets the current policy and its policy-specific rationale is supported by the supplied evidence.",
                  false:
                    "The supplied evidence shows a violation of the current policy or contradicts its policy-specific rationale. Do not reject for unrelated or stale rationale claims.",
                }
              : {
                  true: "The plan shows a real compromise against this policy and the rationale accurately describes it using the supplied evidence. A trade-off need not fully satisfy the policy.",
                  false:
                    "No actual shortfall or compromise against this policy is shown despite sufficient evidence to judge it, or the supplied evidence contradicts the policy-specific rationale. Do not reject a truthful trade-off merely because the plan does not fully satisfy the policy.",
                },
        }
        const options = policyEvidenceOptions(policy, index)
        questions[`persistent_policy_evidence_${index}`] = {
          type: "choice",
          instructions: `Use policyEvidence.${questionId} from the shared state. ${POLICY_CLARIFICATION_GUIDANCE} Which single option explains why the evidence contradicts this claim or why the facts are insufficient to judge it? Choose a recorded fact or a parent clarification only if it directly contradicts this outcome or rationale under the exact policy, respecting qualifiers, exceptions, and truthful trade-offs. A clarification's number is its one-based position in clarificationExchanges. Choose a gap only if the fact is still missing after considering applicable clarifications and prevents judging the claim. For a supported claim or no relevant listed option, choose no_specific_evidence.`,
          criteria: {
            [NO_SPECIFIC_EVIDENCE]:
              "No listed fact or clarification contradicts the claim and no listed gap explains uncertainty.",
            ...Object.fromEntries(
              [...options].map(([id, option]) => [
                id,
                option.kind === "clarification"
                  ? `Accepted parent clarification ${option.ordinal}.`
                  : `${option.kind === "fact" ? "Recorded fact" : "Missing fact"}. ${option.detail}`,
              ]),
            ),
          },
        }
        return options
      })
      persistentPolicies.forEach((policy, index) => {
        if (!policy.ruleId) return
        questions[`persistent_policy_${index}`] = {
          type: "choice",
          instructions: {
            question:
              "Assess the recorded outcome and rationale against the plan. For a trade-off, supported means affirmative evidence verifies the actual compromise and rationale. Select uncertain whenever evidence is missing, ambiguous, or conflicting.",
            policy: policy.value,
            recordedOutcome: policy.outcome,
            rationale: policy.rationale,
            clarificationExchanges: policy.clarificationExchanges ?? [],
            favouriteMarkers: policy.favouriteMarkers,
            planCells: policy.planCells,
            priorWeekPlanCells: policy.priorWeekPlanCells,
            weeklyInventory: policy.weeklyInventory,
            easyBuys: policy.easyBuys,
          },
          criteria: {
            supported:
              policy.outcome === "trade-off"
                ? "Affirmative evidence verifies the recorded compromise and its rationale."
                : "Affirmative evidence shows the plan meets the rule.",
            contradicted:
              policy.outcome === "trade-off"
                ? "Affirmative evidence disproves the recorded compromise or rationale, not merely that the rule is compromised."
                : "Affirmative evidence shows a concrete violation, including a repeated dish marked not favourite when repetition requires a favourite.",
            uncertain:
              "Evidence is missing, ambiguous, or conflicting, so neither compliance nor violation can be established.",
          },
        }
      })
      feedbackChecks.forEach((check, index) => {
        questions[`feedback_${index}`] = {
          type: "noul",
          instructions: {
            question: `Does the final plan satisfy this authoritative feedback request? Use relevant clarification exchanges as parent-provided context, including later corrections, only where they relate to this feedback. Do not infer that an answer applies to an unrelated item or widens the supplied scope. Compare before-and-after cells only within the supplied scope, including whether any reference or candidate cell exists there. Compare the reviewed and final easy-buy lists and their additions/removals against the request. Evaluate any cited policy outcome and rationale against the request, inventory facts, and plan. A cell change or a rationale that only cites the feedback id is not sufficient.`,
            feedback: check.text,
            clarificationExchanges: check.clarificationExchanges ?? [],
            scope: check.scope,
            beforeAfter: check.changes,
            citedOutcomes: check.citedOutcomes,
            weeklyInventory: check.weeklyInventory,
            easyBuys: check.easyBuys,
            reviewedEasyBuys: check.reviewedEasyBuys,
            addedEasyBuys: check.addedEasyBuys,
            removedEasyBuys: check.removedEasyBuys,
            hasReferenceCells: check.hasReferenceCells,
            hasCandidateCells: check.hasCandidateCells,
          },
          criteria: {
            true: "The after-plan evidence satisfies the authoritative feedback request for its scope.",
            false: "The after-plan evidence does not satisfy the request, even if a scoped cell changed.",
          },
        }
      })
      const result = await decisions.decide({
        state: persistentPolicies.length
          ? { instructions: CLASSIFICATION_POLICY, policyEvidence }
          : CLASSIFICATION_POLICY,
        questions,
      })
      const unavailable: NonNullable<EasyBuyClassification["unavailable"]> = {
        easyBuys: [],
        packedMeals: [],
        feedbackChecks: [],
      }
      const nonOrdinaryEasyBuys: NonOrdinaryEasyBuy[] = []
      candidates.forEach((item, index) => {
        const answer = result.answers[`easy_buy_${index}`]
        // A missing or non-`noul` answer never judged the item; treat it as
        // uncertain so an unverified easy buy can never persist.
        if (answer?.type !== "noul" || !isProbability(answer.noul)) {
          unavailable.easyBuys.push(item)
          nonOrdinaryEasyBuys.push({
            item,
            detail: `easy buy "${item}" could not be confirmed as an ordinary grocery item`,
          })
          return
        }
        if (answer.noul <= 1 - threshold) {
          nonOrdinaryEasyBuys.push({
            item,
            detail: `easy buy "${item}" is a long-shelf or specialty item, not an ordinary grocery item`,
          })
        } else if (answer.noul < threshold) {
          nonOrdinaryEasyBuys.push({
            item,
            detail: `easy buy "${item}" could not be confirmed as an ordinary grocery item`,
          })
        }
      })
      const unsuitablePackedMeals: PackedMealClassification[] = []
      const unverifiedPackedMeals: PackedMealClassification[] = []
      packedMeals.forEach((meal, index) => {
        const base = { day: meal.day, slot: meal.slot, dish: meal.dish }
        const answer = result.answers[`packed_meal_${index}`]
        if (answer?.type !== "noul" || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) {
          unavailable.packedMeals.push(meal)
          unverifiedPackedMeals.push({
            ...base,
            detail: `packed meal "${meal.dish}" could not be verified as suitable for ${meal.slot}`,
          })
        } else if (answer.noul <= 1 - threshold) {
          unsuitablePackedMeals.push({
            ...base,
            detail: `packed meal "${meal.dish}" is not suitable for ${meal.slot}`,
          })
        } else if (answer.noul < threshold) {
          unverifiedPackedMeals.push({
            ...base,
            detail: `packed meal "${meal.dish}" could not be verified as suitable for ${meal.slot}`,
          })
        }
      })
      const typedPolicyResults: TypedPolicyClassification[] = []
      const policyOutcomes = persistentPolicies.map((policy, index): PersistentPolicyClassification => {
        const answer = result.answers[`persistent_policy_${index}`]
        if (!policy.ruleId)
          return classifyPolicyOutcome(
            policy,
            answer,
            result.answers[`persistent_policy_evidence_${index}`],
            policyOptions[index],
            threshold,
          )
        const probability = answer?.type === "choice" ? answer.probabilities?.[answer.choice] : undefined
        const score = isProbability(probability) ? probability : undefined
        const verdict =
          answer?.type === "choice" &&
          (answer.choice === "supported" || answer.choice === "contradicted") &&
          score !== undefined &&
          score >= threshold
            ? answer.choice
            : "uncertain"
        typedPolicyResults.push({
          policyId: policy.policyId,
          ruleId: policy.ruleId,
          verdict,
          ...(score === undefined ? {} : { score }),
        })
        const usable =
          answer?.type === "choice" &&
          (answer.choice === "uncertain" ||
            ((answer.choice === "supported" || answer.choice === "contradicted") && score !== undefined))
        return {
          policyId: policy.policyId,
          label: policy.label,
          verdict: usable ? verdict : "verifier-error",
          reason: usable
            ? verdict === "supported"
              ? "claim-supported"
              : verdict === "contradicted"
                ? "claim-contradicted"
                : "ambiguous-score"
            : answer === undefined
              ? "missing-primary-answer"
              : "invalid-primary-answer",
          ...(score === undefined ? {} : { score }),
          detail: `policy "${policy.policyId}" rule "${policy.ruleId}" is ${verdict}`,
        }
      })
      const unaddressedFeedback: FeedbackClassification[] = []
      const unverifiedFeedback: FeedbackClassification[] = []
      feedbackChecks.forEach((check, index) => {
        const answer = result.answers[`feedback_${index}`]
        if (answer?.type !== "noul" || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) {
          unavailable.feedbackChecks.push(check)
          unverifiedFeedback.push({
            feedbackId: check.feedbackId,
            detail: `authoritative feedback "${check.feedbackId}" could not be verified against its scoped before-and-after plan evidence`,
          })
        } else if (answer.noul <= 1 - threshold) {
          unaddressedFeedback.push({
            feedbackId: check.feedbackId,
            detail: `authoritative feedback "${check.feedbackId}" is not satisfied by the after-plan evidence in its scope`,
          })
        } else if (answer.noul < threshold) {
          unverifiedFeedback.push({
            feedbackId: check.feedbackId,
            detail: `authoritative feedback "${check.feedbackId}" could not be verified against its scoped before-and-after plan evidence`,
          })
        }
      })
      return {
        nonOrdinaryEasyBuys,
        unsuitablePackedMeals,
        unverifiedPackedMeals,
        policyOutcomes,
        typedPolicyResults,
        unaddressedFeedback,
        unverifiedFeedback,
        unavailable,
        usage: result.usage,
      }
    },
  }
}

/** Keeps the threshold in `(0.5, 1]`; anything else falls back to the default. */
function clampThreshold(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= MIN_THRESHOLD || value > 1)
    return DEFAULT_ORDINARY_EASY_BUY_THRESHOLD
  return value
}
