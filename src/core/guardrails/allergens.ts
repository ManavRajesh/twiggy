import type { Allergen } from "../data/schemas";
export {
  isCanonicalAllergen,
  normalizeAllergenTag,
  normalizeAllergens,
} from "../domain/allergens";
import { GuardrailError } from "./errors";

export function findAllergenConflicts(
  profileAllergens: Allergen[],
  dishAllergens: readonly string[],
): Allergen[] {
  if (profileAllergens.length === 0 || dishAllergens.length === 0) {
    return [];
  }
  const blocked = new Set<string>(profileAllergens);
  const seen = new Set<Allergen>();
  const conflicts: Allergen[] = [];
  for (const tag of dishAllergens) {
    if (blocked.has(tag) && !seen.has(tag as Allergen)) {
      seen.add(tag as Allergen);
      conflicts.push(tag as Allergen);
    }
  }
  return conflicts;
}

export function mergeExcludedAllergens(
  profileAllergens: Allergen[],
  requestedExclusions: Allergen[] = [],
): Allergen[] {
  return [...new Set<Allergen>([...profileAllergens, ...requestedExclusions])];
}

export function assertNoAllergenConflict(
  profileAllergens: Allergen[],
  dish: { id: string; allergens: readonly string[] },
): void {
  const conflicts = findAllergenConflicts(profileAllergens, dish.allergens);
  if (conflicts.length > 0) {
    throw new GuardrailError(
      422,
      "ALLERGEN_CONFLICT",
      `Dish ${dish.id} contains blocked allergen(s): ${conflicts.join(", ")}`,
      {
        dish_id: dish.id,
        allergens: conflicts,
      },
    );
  }
}
