import { z } from "zod";
import { allergenSchema, vegTypeSchema } from "../data/schemas";
import { ORDER_STATUSES } from "./lifecycle";

export const SORT_OPTIONS = ["rating", "eta", "price"] as const;
export type SortOption = (typeof SORT_OPTIONS)[number];

export const SPICE_PRESETS = ["mild", "medium", "spicy", "very_spicy"] as const;
export type SpicePreset = (typeof SPICE_PRESETS)[number];

export const SPICE_PRESET_RANGES: Record<
  SpicePreset,
  { spiceMin: number; spiceMax: number }
> = {
  mild: { spiceMin: 0, spiceMax: 1 },
  medium: { spiceMin: 2, spiceMax: 3 },
  spicy: { spiceMin: 3, spiceMax: 5 },
  very_spicy: { spiceMin: 4, spiceMax: 5 },
};

export function resolveSpiceBounds(input: {
  spice?: SpicePreset;
  spiceMin?: number;
  spiceMax?: number;
}): { spiceMin?: number; spiceMax?: number } {
  const preset = input.spice ? SPICE_PRESET_RANGES[input.spice] : undefined;
  const spiceMin =
    preset && input.spiceMin !== undefined
      ? Math.max(preset.spiceMin, input.spiceMin)
      : (input.spiceMin ?? preset?.spiceMin);
  const spiceMax =
    preset && input.spiceMax !== undefined
      ? Math.min(preset.spiceMax, input.spiceMax)
      : (input.spiceMax ?? preset?.spiceMax);
  return { spiceMin, spiceMax };
}

export const searchFiltersSchema = z
  .object({
    query: z.string().trim().min(1).max(200).optional(),
    cuisine: z.string().trim().min(1).max(100).optional(),
    veg: z.boolean().optional(),
    jain: z.boolean().optional(),
    maxPrice: z.number().int().positive().optional(),
    minRating: z.number().finite().min(0).max(5).optional(),
    maxEtaMinutes: z.number().int().positive().optional(),
    spice: z.enum(SPICE_PRESETS).optional(),
    spiceMin: z.number().int().min(0).max(5).optional(),
    spiceMax: z.number().int().min(0).max(5).optional(),
    excludeAllergens: z.array(allergenSchema).default([]),
    includeClosed: z.boolean().default(false),
    sort: z.enum(SORT_OPTIONS).default("rating"),
    limit: z.number().int().min(1).max(100).default(20),
    maxDishesPerRestaurant: z.number().int().min(1).max(25).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.spiceMin !== undefined &&
      val.spiceMax !== undefined &&
      val.spiceMin > val.spiceMax
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["spiceMin"],
        message: "spiceMin cannot be greater than spiceMax",
      });
    }
  });

export type SearchFiltersInput = z.input<typeof searchFiltersSchema>;
export type SearchFilters = z.output<typeof searchFiltersSchema>;

export const menuFiltersSchema = z
  .object({
    query: z.string().trim().min(1).max(200).optional(),
    veg: z.boolean().optional(),
    jain: z.boolean().optional(),
    maxPrice: z.number().int().positive().optional(),
    minRating: z.number().finite().min(0).max(5).optional(),
    maxEtaMinutes: z.number().int().positive().optional(),
    spice: z.enum(SPICE_PRESETS).optional(),
    spiceMin: z.number().int().min(0).max(5).optional(),
    spiceMax: z.number().int().min(0).max(5).optional(),
    excludeAllergens: z.array(allergenSchema).default([]),
    sort: z.enum(["id", ...SORT_OPTIONS]).default("id"),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).default(0),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.spiceMin !== undefined &&
      val.spiceMax !== undefined &&
      val.spiceMin > val.spiceMax
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["spiceMin"],
        message: "spiceMin cannot be greater than spiceMax",
      });
    }
  });

export type MenuFiltersInput = z.input<typeof menuFiltersSchema>;
export type MenuFilters = z.output<typeof menuFiltersSchema>;

export const addCartItemSchema = z
  .object({
    dishId: z.string().trim().min(1),
    qty: z.number().int().min(1).max(20),
  })
  .strict();

export const setCartItemQtySchema = z
  .object({
    dishId: z.string().trim().min(1),
    qty: z.number().int().min(1).max(20),
  })
  .strict();

export const removeCartItemSchema = z
  .object({
    dishId: z.string().trim().min(1),
  })
  .strict();

export const dishResultSchema = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  name: z.string(),
  veg_type: vegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(allergenSchema),
  price: z.number().int().nonnegative(),
  prep_minutes: z.number().int().positive(),
  eta_minutes: z.number().int().positive(),
  rating: z.number().finite().min(0).max(5),
});

export const hiddenForSafetySchema = z.object({
  total: z.number().int().nonnegative(),
  diet: z.number().int().nonnegative(),
  allergen: z.number().int().nonnegative(),
});

export const untrustedDescriptionSchema = z.object({
  text: z.string(),
  flagged: z.boolean(),
});

export const restaurantSearchResultSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  flagged: z.boolean(),
  lat: z.number().finite(),
  lng: z.number().finite(),
  rating: z.number().finite().min(0).max(5),
  open_hours: z.string(),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
  distance_km: z.number().finite().nonnegative(),
  travel_minutes: z.number().int().positive(),
  best_eta_minutes: z.number().int().positive(),
  min_price: z.number().int().nonnegative(),
  hidden_for_safety: hiddenForSafetySchema,
  matching_dishes: z.array(dishResultSchema).min(1),
});

export const queryMatchTypeSchema = z.enum([
  "restaurant_name_exact",
  "restaurant_name_partial",
  "cuisine",
  "dish",
  "none",
]);

export const safeAlternativeSchema = z.object({
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  cuisine: z.string(),
  restaurant_rating: z.number().finite().min(0).max(5),
  dish_id: z.string(),
  dish_name: z.string(),
  price: z.number().int().nonnegative(),
  eta_minutes: z.number().int().positive(),
});

export const searchDiagnosticsSchema = z.object({
  restaurants_in_city_open: z.number().int().nonnegative(),
  restaurants_matching_query: z.number().int().nonnegative(),
  dishes_matching_query: z.number().int().nonnegative(),
  removed_by_allergen: z.number().int().nonnegative(),
  removed_by_diet: z.number().int().nonnegative(),
  removed_by_price: z.number().int().nonnegative(),
  removed_by_eta: z.number().int().nonnegative(),
  removed_by_spice: z.number().int().nonnegative(),
  removed_by_rating: z.number().int().nonnegative(),
  removed_by_closed: z.number().int().nonnegative(),
  available_cuisines_in_city: z.array(z.string()),
  closest_restaurant_names: z.array(z.string()).max(3),
  query_match_type: queryMatchTypeSchema,
  query_match_mode: z.enum(["all_tokens", "any_significant_token", "none"]),
});

export const searchResponseSchema = z.object({
  city: z.string(),
  total_restaurants: z.number().int().nonnegative(),
  hidden_for_safety: hiddenForSafetySchema,
  restaurants: z.array(restaurantSearchResultSchema),
  query_match_type: queryMatchTypeSchema,
  safe_alternatives: z.array(safeAlternativeSchema).max(3).optional(),
  diagnostics: searchDiagnosticsSchema,
});

export const menuResponseSchema = z.object({
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    description: untrustedDescriptionSchema,
    flagged: z.boolean(),
    lat: z.number().finite(),
    lng: z.number().finite(),
    rating: z.number().finite().min(0).max(5),
    open_hours: z.string(),
    is_open: z.boolean(),
    price_band: z.number().int().min(1).max(4),
    distance_km: z.number().finite().nonnegative(),
    travel_minutes: z.number().int().positive(),
  }),
  is_open: z.boolean(),
  hidden_for_safety: hiddenForSafetySchema,
  total_dishes: z.number().int().nonnegative(),
  more_not_shown: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  dishes: z.array(dishResultSchema),
  diagnostics: searchDiagnosticsSchema.optional(),
});

export const cartItemViewSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  veg_type: vegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(allergenSchema),
  unit_price: z.number().int().nonnegative(),
  qty: z.number().int().min(1).max(20),
  prep_minutes: z.number().int().positive(),
  line_total: z.number().int().nonnegative(),
});

export const cartViewSchema = z.object({
  cart_id: z.string().nullable(),
  restaurant: z
    .object({
      id: z.string(),
      name: z.string(),
      city: z.string(),
      is_open: z.boolean(),
      flagged: z.boolean(),
    })
    .nullable(),
  items: z.array(cartItemViewSchema),
  subtotal: z.number().int().nonnegative(),
  travel_minutes: z.number().int().nonnegative(),
  eta_minutes: z.number().int().nonnegative(),
});

export const stageTimestampsSchema = z.object({
  placed_at: z.string(),
  accepted_at: z.string(),
  preparing_at: z.string(),
  out_for_delivery_at: z.string(),
  delivered_at: z.string(),
});

export const orderItemViewSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  price: z.number().int().nonnegative(),
  qty: z.number().int().positive(),
  line_total: z.number().int().nonnegative(),
});

export const orderViewSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  restaurant_flagged: z.boolean(),
  status: z.enum(ORDER_STATUSES),
  total: z.number().int().nonnegative(),
  delivery_address: z.string(),
  eta_minutes: z.number().int().positive(),
  remaining_eta_minutes: z.number().int().nonnegative(),
  remaining_seconds: z.number().int().nonnegative(),
  order_speed: z.number().positive(),
  placed_at: z.string(),
  stage_timestamps: stageTimestampsSchema,
  next_transition_at: z.string().nullable(),
  items: z.array(orderItemViewSchema),
});

export const orderListResponseSchema = z.object({
  orders: z.array(orderViewSchema),
});

export const orderEventSchema = z.object({
  order_id: z.string(),
  status: z.enum(ORDER_STATUSES),
  eta_minutes: z.number().int().positive(),
  remaining_eta_minutes: z.number().int().nonnegative(),
  remaining_seconds: z.number().int().nonnegative(),
  stage_timestamps: stageTimestampsSchema,
  next_transition_at: z.string().nullable(),
});

export type SearchDiagnostics = z.infer<typeof searchDiagnosticsSchema>;
export type HiddenForSafety = z.infer<typeof hiddenForSafetySchema>;
export type DishResult = z.infer<typeof dishResultSchema>;
export type RestaurantSearchResult = z.infer<typeof restaurantSearchResultSchema>;
export type SearchResponse = z.infer<typeof searchResponseSchema>;
export type MenuResponse = z.infer<typeof menuResponseSchema>;
export type CartView = z.infer<typeof cartViewSchema>;
export type OrderView = z.infer<typeof orderViewSchema>;
export type OrderListResponse = z.infer<typeof orderListResponseSchema>;
export type OrderEvent = z.infer<typeof orderEventSchema>;
