import { computeCoverageSet } from "./coverage"
import { effectiveMealSlot, HALF_DAY_SNACK_MAX_COOK_MINUTES, mealDefinitionFitsSlot } from "./half-day"
import { normalizeIngredient } from "./ingredient-normalization"
import type {
  MealCell,
  MealDefinition,
  MealPlanCandidate,
  MealPlanContext,
  MealPlanFailure,
  MealPlanHydrationResult,
  MealPlanSelectionCandidate,
  MealPlanSelectionPatch,
  MealSelection,
  NewMealProposal,
} from "./types"

const MAX_HINT_LENGTH = 120
const FIRST_PRINTABLE_ASCII = 32
const DELETE_CHARACTER = 127
const FIRST_C1_CONTROL = 0x80
const LAST_C1_CONTROL = 0x9f
const LINE_SEPARATOR = 0x2028
const PARAGRAPH_SEPARATOR = 0x2029

/** Check whether an ingredient spelling is safe to include in feedback. */
function safeHint(value: string): boolean {
  return (
    value.length <= MAX_HINT_LENGTH &&
    [...value].every((character) => {
      const code = character.charCodeAt(0)
      return (
        code >= FIRST_PRINTABLE_ASCII &&
        code !== DELETE_CHARACTER &&
        !(code >= FIRST_C1_CONTROL && code <= LAST_C1_CONTROL) &&
        code !== LINE_SEPARATOR &&
        code !== PARAGRAPH_SEPARATOR
      )
    })
  )
}

/** Definition names. */
function definitionNames(definition: MealDefinition): string[] {
  return [definition.name, ...(definition.aliases ?? [])].map((value) => value.trim().toLocaleLowerCase())
}

/** Allowed choices. */
function allowedChoices(definition: MealDefinition): Set<string> {
  return new Set(
    [...(definition.optionalIngredients ?? []), ...(definition.allowedIngredientChoices ?? [])].map(
      normalizeIngredient,
    ),
  )
}

/** Selection uses prep. */
function selectionUsesPrep(selection: MealSelection): boolean {
  return "usesPriorNightPrep" in selection && selection.usesPriorNightPrep === true
}

/** Selection aliases. */
function selectionAliases(selection: MealSelection): Record<string, string> {
  return "ingredientAliasesUsed" in selection ? (selection.ingredientAliasesUsed ?? {}) : {}
}

/** Validate proposal. */
function validateProposal(proposal: NewMealProposal): string | undefined {
  if (!proposal.name.trim()) return "name is required"
  if (!proposal.vegetarian) return "new meals must be vegetarian"
  if (proposal.halfDaySnack && proposal.cookMinutes > HALF_DAY_SNACK_MAX_COOK_MINUTES)
    return `half-day snacks must take no more than ${HALF_DAY_SNACK_MAX_COOK_MINUTES} cook minutes`
  if (!proposal.principalIngredients.length) return "principalIngredients is required"
  if (!proposal.suitableSlots.length) return "suitableSlots is required"
  if (!proposal.ingredients.length) return "ingredients is required"
  if (!Number.isFinite(proposal.cookMinutes) || proposal.cookMinutes < 0) return "cookMinutes must be non-negative"
  if (!["none", "optional", "required"].includes(proposal.priorNightPrep)) return "invalid priorNightPrep"
  return undefined
}

/** Definition from proposal. */
function definitionFromProposal(proposal: NewMealProposal, id: string): MealDefinition {
  return {
    id,
    name: proposal.name.trim(),
    principalIngredients: proposal.principalIngredients,
    vegetarian: true,
    suitableSlots: proposal.suitableSlots,
    halfDaySnack: proposal.halfDaySnack,
    packedFood: proposal.packedFood,
    typicalCookMinutes: proposal.cookMinutes,
    priorNightPrep: proposal.priorNightPrep,
    requiredIngredients: proposal.ingredients,
    optionalIngredients: [],
    status: "provisional",
  }
}

/** Is known. */
function isKnown(selection: MealSelection): selection is Extract<MealSelection, { mealDefinitionId: string }> {
  return "mealDefinitionId" in selection
}

/** Is provisional. */
function isProvisional(selection: MealSelection): selection is Extract<MealSelection, { provisionalMealId: string }> {
  return "provisionalMealId" in selection
}

/**
 * Converts the compact LLM selection contract to the durable MealCell contract.
 * Packing facts for exact selections travel separately from the durable cells.
 */
export function hydrateMealPlan(
  selectionCandidate: MealPlanSelectionCandidate,
  context: MealPlanContext,
  createId: () => string = () => `provisional_${crypto.randomUUID()}`,
  allowMissingRequiredIngredients = false,
): MealPlanHydrationResult {
  const failures: MealPlanFailure[] = []
  const established = (context.profile.mealDefinitions ?? []).filter(
    (definition) => definition.status === "established",
  )
  const inherited = context.provisionalMealDefinitions ?? []
  const definitionById = new Map([...established, ...inherited].map((definition) => [definition.id, definition]))
  const allNames = new Set([...established, ...inherited].flatMap(definitionNames))
  const generated: MealDefinition[] = []
  const generatedNames = new Set<string>()
  const catalogApprovedPackedCells = new Set<string>()
  const grid: Record<string, Record<string, MealCell>> = {}
  const packedFoodByCell = new Map<MealCell, NonNullable<MealDefinition["packedFood"]>>()
  const availableIngredientNames = [
    ...context.weeklyInventory.items.filter((item) => item.status !== "unavailable").map((item) => item.name),
    ...context.profile.pantryBaseline,
    ...selectionCandidate.easyBuys,
  ]
  const availableIngredients = new Map(availableIngredientNames.map((name) => [normalizeIngredient(name), name]))
  const unavailableIngredients = new Set(
    context.weeklyInventory.items
      .filter((item) => item.status === "unavailable")
      .map((item) => normalizeIngredient(item.name)),
  )
  const coverage = computeCoverageSet(context)
  const allowedCells = new Set(coverage.required.map(({ day, slotId }) => `${day}\u0000${slotId}`))
  const closedDays = new Set(coverage.closedDays)
  const droppedCells = new Set(coverage.droppedSlots.map(({ day, slotId }) => `${day}\u0000${slotId}`))

  for (const [day, selections] of Object.entries(selectionCandidate.grid)) {
    const cells: Record<string, MealCell> = {}
    grid[day] = cells
    for (const [slotId, selection] of Object.entries(selections)) {
      const position = `${day}\u0000${slotId}`
      if (!allowedCells.has(position) && !closedDays.has(day) && !droppedCells.has(position)) {
        failures.push({
          code: "unconfigured_cell",
          day,
          slot: slotId,
          detail: "cell is outside the configured schedule",
        })
        continue
      }
      let definition: MealDefinition | undefined
      if (isKnown(selection)) {
        definition = definitionById.get(selection.mealDefinitionId)
        if (definition?.status !== "established") {
          failures.push({
            code: "unknown_meal_definition",
            day,
            slot: slotId,
            detail: `unknown established meal definition "${selection.mealDefinitionId}"`,
          })
          continue
        }
      } else if (isProvisional(selection)) {
        definition = definitionById.get(selection.provisionalMealId)
        if (definition?.status !== "provisional") {
          failures.push({
            code: "unknown_meal_definition",
            day,
            slot: slotId,
            detail: `unknown provisional meal definition "${selection.provisionalMealId}"`,
          })
          continue
        }
      } else {
        if (!context.profile.allowNewFoods) {
          failures.push({
            code: "new_meal_not_allowed",
            day,
            slot: slotId,
            detail: "new meals are disabled for this household",
          })
          continue
        }
        const invalid = validateProposal(selection.proposedMeal)
        const name = selection.proposedMeal.name.trim().toLocaleLowerCase()
        if (invalid) {
          failures.push({ code: "invalid_new_meal", day, slot: slotId, detail: invalid })
          continue
        }
        if (allNames.has(name) || generatedNames.has(name)) {
          failures.push({
            code: "duplicate_meal_selection",
            day,
            slot: slotId,
            detail: `new meal "${selection.proposedMeal.name}" duplicates an existing meal`,
          })
          continue
        }
        definition = definitionFromProposal(selection.proposedMeal, createId())
        generated.push(definition)
        generatedNames.add(name)
      }

      const choices = "ingredientChoices" in selection ? (selection.ingredientChoices ?? []) : []
      const allowed = allowedChoices(definition)
      const seenChoices = new Set<string>()
      const validChoices: string[] = []
      for (const choice of choices) {
        const choiceKey = normalizeIngredient(choice)
        if (seenChoices.has(choiceKey) || !allowed.has(choiceKey)) {
          failures.push({
            code: "invalid_ingredient_choice",
            day,
            slot: slotId,
            detail: `ingredient choice "${choice}" is not permitted by ${definition.id}`,
          })
        } else {
          validChoices.push(choice)
        }
        seenChoices.add(choiceKey)
      }
      const ingredients = [...definition.requiredIngredients, ...validChoices]
      const aliases = selectionAliases(selection)
      const aliasByTarget = new Map<string, string>()
      const usedSources = new Set<string>()
      for (const [source, target] of Object.entries(aliases)) {
        const sourceKey = normalizeIngredient(source)
        const targetKey = normalizeIngredient(target)
        const availableSource = availableIngredients.get(sourceKey)
        let reason = ""
        if (!sourceKey) reason = "available ingredient is blank"
        else if (!targetKey) reason = "definition ingredient is blank"
        else if (!availableSource) {
          reason = "source is not an available inventory, pantry, or easy-buy entry"
          const direct = availableIngredients.get(targetKey)
          if (
            direct &&
            safeHint(direct) &&
            ingredients.some((ingredient) => normalizeIngredient(ingredient) === targetKey)
          ) {
            reason += `; target is already available as ${JSON.stringify(direct)}; remove the alias`
          } else {
            const matches = [
              ...new Set(
                availableIngredientNames.filter((name) => {
                  if (!safeHint(name) || unavailableIngredients.has(normalizeIngredient(name))) return false
                  const parts = /^([^()]+)\s+\(([^()]+)\)$/.exec(name)
                  return parts && [parts[1], parts[2]].some((part) => normalizeIngredient(part) === sourceKey)
                }),
              ),
            ]
            if (matches.length === 1)
              reason += `; available entry ${JSON.stringify(matches[0])} may be used in full if it is the same ingredient`
          }
        } else if (!ingredients.some((ingredient) => normalizeIngredient(ingredient) === targetKey))
          reason = "target is not a required ingredient or selected permitted choice"
        else if (aliasByTarget.has(targetKey)) reason = "target is already mapped by another alias"
        else if (usedSources.has(sourceKey)) reason = "source is already used by another alias"
        if (reason) {
          failures.push({
            code: "invalid_ingredient_alias",
            day,
            slot: slotId,
            detail: `ingredient alias ${JSON.stringify(source)} → ${JSON.stringify(target)}: ${reason}`,
          })
          continue
        }
        if (availableSource === undefined) continue
        aliasByTarget.set(targetKey, availableSource)
        usedSources.add(sourceKey)
      }
      const resolvedIngredients = ingredients.map((ingredient) => {
        const key = normalizeIngredient(ingredient)
        const direct = availableIngredients.get(key)
        if (direct) return direct
        const aliased = aliasByTarget.get(key)
        if (aliased) return aliased
        if (unavailableIngredients.has(key) || (!allowMissingRequiredIngredients && !availableIngredients.has(key))) {
          failures.push({
            code: "required_ingredient_unavailable",
            day,
            slot: slotId,
            detail: `required ingredient "${ingredient}" is unavailable`,
          })
        }
        return ingredient
      })

      const matchesDefinitionIngredients =
        resolvedIngredients.length === definition.requiredIngredients.length &&
        definition.requiredIngredients.every(
          (ingredient, index) => normalizeIngredient(ingredient) === normalizeIngredient(resolvedIngredients[index]),
        )
      const slot = effectiveMealSlot(context, day, slotId)
      const fitsSlot = mealDefinitionFitsSlot(definition, context, day, slotId)
      if (!fitsSlot) {
        failures.push({
          code: "slot_unsuitable",
          day,
          slot: slotId,
          detail: `${definition.name} is not suitable for ${slotId}`,
        })
      }
      if (slot?.packed) {
        if (!definition.packedFood?.suitable || (slot.dry && !definition.packedFood.dry)) {
          failures.push({
            code: "packed_slot_unsuitable",
            day,
            slot: slotId,
            detail: `${definition.name} is not suitable for this packed slot`,
          })
        } else if (fitsSlot && isKnown(selection) && matchesDefinitionIngredients) {
          catalogApprovedPackedCells.add(position)
        }
      }

      const priorNightPrep =
        definition.priorNightPrep === "required" ||
        (definition.priorNightPrep === "optional" && selectionUsesPrep(selection))
      const cell: MealCell = {
        dish: definition.name,
        vegetarian: true,
        items: resolvedIngredients,
        cookMinutes: definition.typicalCookMinutes,
        priorNightPrep,
      }
      cells[slotId] = cell
      if (definition.status === "established" && definition.packedFood && matchesDefinitionIngredients)
        packedFoodByCell.set(cell, definition.packedFood)
    }
  }

  return {
    candidate:
      failures.length === 0
        ? { grid, easyBuys: selectionCandidate.easyBuys, policyOutcomes: selectionCandidate.policyOutcomes }
        : undefined,
    catalogApprovedPackedCells: failures.length === 0 ? catalogApprovedPackedCells : new Set(),
    provisionalMealDefinitions: [...inherited, ...generated],
    packedFoodByCell,
    failures,
  }
}

/**
 * Hydrates only a revision's changed selections, then overlays them on the
 * authoritative active candidate. Omitted cells remain byte-for-byte the
 * existing hydrated MealCells and have no current catalog selection evidence.
 */
export function hydrateMealPlanPatch(
  patch: MealPlanSelectionPatch,
  base: MealPlanCandidate,
  context: MealPlanContext,
  createId: () => string = () => `provisional_${crypto.randomUUID()}`,
): MealPlanHydrationResult {
  const hydrated = hydrateMealPlan(
    {
      grid: patch.grid,
      easyBuys: base.easyBuys,
      policyOutcomes: patch.policyOutcomes ?? base.policyOutcomes,
    },
    context,
    createId,
    true,
  )
  if (!hydrated.candidate) return hydrated

  const grid: Record<string, Record<string, MealCell>> = {}
  for (const [day, cells] of Object.entries(base.grid)) grid[day] = { ...cells }
  for (const [day, cells] of Object.entries(hydrated.candidate.grid)) {
    grid[day] = { ...(grid[day] ?? {}), ...cells }
  }
  return {
    ...hydrated,
    candidate: { ...hydrated.candidate, grid },
  }
}
