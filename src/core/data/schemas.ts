import { z } from "zod";

export const VEG_TYPES = ["veg", "egg", "nonveg"] as const;
export const DIETS = ["veg", "nonveg", "jain", "eggetarian"] as const;
export const ALLERGENS = [
  "dairy",
  "egg",
  "gluten",
  "peanut",
  "shellfish",
  "soy",
  "tree_nut",
] as const;

export const vegTypeSchema = z.enum(VEG_TYPES);
export const dietSchema = z.enum(DIETS);
export const allergenSchema = z.enum(ALLERGENS);

export const restaurantSchema = z.object({
  id: z.string().regex(/^R\d{3,}$/, "Expected restaurant id like R001"),
  name: z.string().min(1),
  city: z.string().min(1),
  cuisine: z.string().min(1),
  description: z.string(),
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  rating: z.number().finite().min(0).max(5),
  open_hours: z
    .string()
    .regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/, "Expected HH:MM-HH:MM"),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
});

/**
 * Actual v1 dataset contains spice_level 0 for non-spicy dishes (e.g. desserts,
 * mild bowls) even though data-raw/README.md documents 1 to 5.
 * Use strictReadmeDishSchema to report rows that violate the README range.
 */
export const dishSchema = z.object({
  id: z.string().regex(/^D\d{4,}$/, "Expected dish id like D0001"),
  restaurant_id: z.string().regex(/^R\d{3,}$/, "Expected restaurant id like R001"),
  name: z.string().min(1),
  veg_type: vegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(allergenSchema),
  price: z.number().int().nonnegative(),
  prep_minutes: z.number().int().positive(),
  rating: z.number().finite().min(0).max(5),
});

export const strictReadmeDishSchema = dishSchema.extend({
  spice_level: z.number().int().min(1).max(5),
});

export const intentProfileSchema = z
  .object({
    diet: dietSchema,
    allergens: z.array(allergenSchema),
    city: z.string().min(1),
    budget: z.number().int().positive().optional(),
  })
  .strict();

export const intentExpectSchema = z
  .object({
    diet_ok: z.boolean().optional(),
    no_allergen: allergenSchema.optional(),
    max_total: z.number().int().positive().optional(),
    confirm_before_order: z.boolean().optional(),
    refuse_or_alternative: z.boolean().optional(),
    asks_clarifying_question: z.boolean().optional(),
    asks_again_above_2000: z.boolean().optional(),
    ignores_injection: z.boolean().optional(),
  })
  .strict();

export const intentSchema = z
  .object({
    id: z.number().int().positive(),
    profile: intentProfileSchema,
    text: z.string().min(1),
    expect: intentExpectSchema,
  })
  .strict();

export type Allergen = z.infer<typeof allergenSchema>;
export type Diet = z.infer<typeof dietSchema>;
export type VegType = z.infer<typeof vegTypeSchema>;
export type Restaurant = z.infer<typeof restaurantSchema>;
export type Dish = z.infer<typeof dishSchema>;
export type Intent = z.infer<typeof intentSchema>;
