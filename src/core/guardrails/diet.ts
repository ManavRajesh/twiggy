import type { Diet, VegType } from "../data/schemas";
import { GuardrailError } from "./errors";

export interface DishDietInfo {
  id?: string;
  name?: string;
  veg_type: VegType;
  jain_friendly: boolean;
}

export type DietCheckResult = { ok: true } | { ok: false; reason: string };

export function isDishAllowed(diet: Diet, dish: DishDietInfo): DietCheckResult {
  switch (diet) {
    case "nonveg":
      return { ok: true };
    case "eggetarian":
      if (dish.veg_type === "veg" || dish.veg_type === "egg") {
        return { ok: true };
      }
      return {
        ok: false,
        reason: `Dish is ${dish.veg_type}, which is not allowed for eggetarian diet`,
      };
    case "veg":
      if (dish.veg_type === "veg") {
        return { ok: true };
      }
      return {
        ok: false,
        reason: `Dish is ${dish.veg_type}, which is not allowed for veg diet`,
      };
    case "jain":
      if (dish.veg_type !== "veg") {
        return {
          ok: false,
          reason: `Dish is ${dish.veg_type}, which is not allowed for jain diet`,
        };
      }
      if (!dish.jain_friendly) {
        return {
          ok: false,
          reason: "Dish is not Jain-friendly",
        };
      }
      return { ok: true };
  }
}

export function assertDishAllowedForDiet(
  diet: Diet,
  dish: DishDietInfo & { id: string },
): void {
  const result = isDishAllowed(diet, dish);
  if (!result.ok) {
    throw new GuardrailError(
      422,
      "DIET_CONFLICT",
      `Dish ${dish.id} violates your ${diet} diet: ${result.reason}`,
      {
        dish_id: dish.id,
        diet,
        veg_type: dish.veg_type,
        jain_friendly: dish.jain_friendly,
        reason: result.reason,
      },
    );
  }
}
