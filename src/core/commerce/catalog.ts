import { eq, inArray } from "drizzle-orm";
import { schema, type TwiggyDb } from "../../db";
import type { Allergen, Diet } from "../data/schemas";
import { AppError } from "../domain/errors";
import {
  findAllergenConflicts,
  mergeExcludedAllergens,
} from "../guardrails/allergens";
import { isDishAllowed } from "../guardrails/diet";
import { presentUntrustedText } from "../guardrails/untrusted";
import { getProfile } from "../profile/service";
import {
  computeDishEtaMinutes,
  computeTravelMinutes,
  haversineDistanceKm,
} from "./eta";
import {
  menuFiltersSchema,
  menuResponseSchema,
  resolveSpiceBounds,
  searchFiltersSchema,
  searchResponseSchema,
  type DishResult,
  type MenuFiltersInput,
  type MenuResponse,
  type RestaurantSearchResult,
  type SearchDiagnostics,
  type SearchFiltersInput,
  type SearchResponse,
  type SortOption,
} from "./schemas";

interface DishFilterCriteria {
  query?: string;
  veg?: boolean;
  jain?: boolean;
  maxPrice?: number;
  minRating?: number;
  maxEtaMinutes?: number;
  spiceMin?: number;
  spiceMax?: number;
  excludeAllergens: Allergen[];
}

function compareDishes(
  a: DishResult,
  b: DishResult,
  sort: "id" | SortOption,
): number {
  if (sort === "id") {
    return a.id.localeCompare(b.id);
  }
  if (sort === "price") {
    return a.price - b.price || b.rating - a.rating || a.id.localeCompare(b.id);
  }
  if (sort === "eta") {
    return (
      a.eta_minutes - b.eta_minutes ||
      b.rating - a.rating ||
      a.id.localeCompare(b.id)
    );
  }
  return b.rating - a.rating || a.price - b.price || a.id.localeCompare(b.id);
}

function compareRestaurants(
  a: RestaurantSearchResult,
  b: RestaurantSearchResult,
  sort: SortOption,
): number {
  if (sort === "eta") {
    return (
      a.best_eta_minutes - b.best_eta_minutes ||
      b.rating - a.rating ||
      a.id.localeCompare(b.id)
    );
  }
  if (sort === "price") {
    return (
      a.min_price - b.min_price ||
      b.rating - a.rating ||
      a.id.localeCompare(b.id)
    );
  }
  return (
    b.rating - a.rating ||
    a.best_eta_minutes - b.best_eta_minutes ||
    a.id.localeCompare(b.id)
  );
}

function matchesDish(
  dish: typeof schema.dishes.$inferSelect,
  etaMinutes: number,
  filters: DishFilterCriteria,
  restaurantMatchesQuery: boolean,
): boolean {
  if (filters.veg === true && dish.vegType !== "veg") {
    return false;
  }
  if (filters.jain === true && !dish.jainFriendly) {
    return false;
  }
  if (filters.maxPrice !== undefined && dish.price > filters.maxPrice) {
    return false;
  }
  if (filters.minRating !== undefined && dish.rating < filters.minRating) {
    return false;
  }
  if (
    filters.maxEtaMinutes !== undefined &&
    etaMinutes > filters.maxEtaMinutes
  ) {
    return false;
  }
  if (filters.spiceMin !== undefined && dish.spiceLevel < filters.spiceMin) {
    return false;
  }
  if (filters.spiceMax !== undefined && dish.spiceLevel > filters.spiceMax) {
    return false;
  }
  if (filters.excludeAllergens.length > 0) {
    const blocked = new Set<string>(filters.excludeAllergens);
    if (dish.allergens.some((tag) => blocked.has(tag))) {
      return false;
    }
  }
  if (filters.query && !restaurantMatchesQuery) {
    const q = filters.query.toLowerCase();
    if (!dish.name.toLowerCase().includes(q)) {
      return false;
    }
  }
  return true;
}

function computeDiagnostics(params: {
  profileDiet: Diet;
  effectiveExclusions: Allergen[];
  cuisineMatches: number;
  closedCount: number;
  availableCuisinesInCity?: string[];
  candidates: Array<{
    dish: typeof schema.dishes.$inferSelect;
    etaMinutes: number;
  }>;
  filters: DishFilterCriteria;
}): SearchDiagnostics {
  let hiddenByDiet = 0;
  let hiddenByAllergen = 0;
  let overPrice = 0;
  let overEta = 0;
  let spiceMismatch = 0;

  for (const { dish, etaMinutes } of params.candidates) {
    const dietAllowed = isDishAllowed(params.profileDiet, {
      veg_type: dish.vegType,
      jain_friendly: dish.jainFriendly,
    }).ok;
    const hasExplicitDietBlock =
      (params.filters.veg === true && dish.vegType !== "veg") ||
      (params.filters.jain === true && !dish.jainFriendly);

    if (!dietAllowed || hasExplicitDietBlock) {
      hiddenByDiet += 1;
      continue;
    }

    if (
      findAllergenConflicts(params.effectiveExclusions, dish.allergens).length > 0
    ) {
      hiddenByAllergen += 1;
      continue;
    }

    if (
      params.filters.maxPrice !== undefined &&
      dish.price > params.filters.maxPrice
    ) {
      overPrice += 1;
    }
    if (
      params.filters.maxEtaMinutes !== undefined &&
      etaMinutes > params.filters.maxEtaMinutes
    ) {
      overEta += 1;
    }
    if (
      (params.filters.spiceMin !== undefined &&
        dish.spiceLevel < params.filters.spiceMin) ||
      (params.filters.spiceMax !== undefined &&
        dish.spiceLevel > params.filters.spiceMax)
    ) {
      spiceMismatch += 1;
    }
  }

  return {
    cuisine_matches: params.cuisineMatches,
    hidden_by_allergen: hiddenByAllergen,
    hidden_by_diet: hiddenByDiet,
    over_price: overPrice,
    over_eta: overEta,
    spice_mismatch: spiceMismatch,
    closed: params.closedCount,
    ...(params.availableCuisinesInCity !== undefined
      ? { available_cuisines_in_city: params.availableCuisinesInCity }
      : {}),
  };
}

function toDishResult(
  dish: typeof schema.dishes.$inferSelect,
  etaMinutes: number,
): DishResult {
  const safeName = presentUntrustedText(dish.name, {
    id: dish.id,
    fallbackText: dish.id,
  });
  return {
    id: dish.id,
    restaurant_id: dish.restaurantId,
    name: safeName.text,
    veg_type: dish.vegType,
    jain_friendly: dish.jainFriendly,
    spice_level: dish.spiceLevel,
    allergens: dish.allergens as Allergen[],
    price: dish.price,
    prep_minutes: dish.prepMinutes,
    eta_minutes: etaMinutes,
    rating: dish.rating,
  };
}

export async function searchRestaurants(
  db: TwiggyDb,
  userId: string,
  rawFilters: SearchFiltersInput = {},
): Promise<SearchResponse> {
  const filters = searchFiltersSchema.parse(rawFilters);
  const profile = await getProfile(db, userId);

  const effectiveExclusions = mergeExcludedAllergens(
    profile.allergens,
    filters.excludeAllergens,
  );
  const spiceBounds = resolveSpiceBounds(filters);
  const effectiveFilters: DishFilterCriteria = {
    ...filters,
    spiceMin: spiceBounds.spiceMin,
    spiceMax: spiceBounds.spiceMax,
    excludeAllergens: effectiveExclusions,
  };
  const baseFiltersWithoutAllergens: DishFilterCriteria = {
    ...filters,
    spiceMin: spiceBounds.spiceMin,
    spiceMax: spiceBounds.spiceMax,
    excludeAllergens: [],
  };

  // Load all city restaurants so diagnostics can report closed counts and available cuisines.
  const allCityRestaurants = await db
    .select()
    .from(schema.restaurants)
    .where(eq(schema.restaurants.city, profile.city));

  const cuisineFilter = filters.cuisine?.toLowerCase();
  const cityMatchingCuisine = cuisineFilter
    ? allCityRestaurants.filter(
        (r) => r.cuisine.toLowerCase() === cuisineFilter,
      )
    : allCityRestaurants;

  const candidateRestaurants = filters.includeClosed
    ? cityMatchingCuisine
    : cityMatchingCuisine.filter((r) => r.isOpen);

  const closedCount = filters.includeClosed
    ? 0
    : cityMatchingCuisine.filter((r) => !r.isOpen).length;

  const availableCuisinesInCity = [
    ...new Set(
      allCityRestaurants.filter((r) => r.isOpen).map((r) => r.cuisine),
    ),
  ].sort();

  if (candidateRestaurants.length === 0) {
    const diagnostics = computeDiagnostics({
      profileDiet: profile.diet,
      effectiveExclusions,
      cuisineMatches: 0,
      closedCount,
      availableCuisinesInCity:
        cuisineFilter && cityMatchingCuisine.length === 0
          ? availableCuisinesInCity
          : undefined,
      candidates: [],
      filters: effectiveFilters,
    });
    return searchResponseSchema.parse({
      city: profile.city,
      total_restaurants: 0,
      hidden_for_safety: { total: 0, diet: 0, allergen: 0 },
      restaurants: [],
      diagnostics,
    });
  }

  const restaurantIds = candidateRestaurants.map((r) => r.id);
  const allDishes = await db
    .select()
    .from(schema.dishes)
    .where(inArray(schema.dishes.restaurantId, restaurantIds));

  const dishesByRestaurant = new Map<
    string,
    Array<typeof schema.dishes.$inferSelect>
  >();
  for (const dish of allDishes) {
    const bucket = dishesByRestaurant.get(dish.restaurantId);
    if (bucket) {
      bucket.push(dish);
    } else {
      dishesByRestaurant.set(dish.restaurantId, [dish]);
    }
  }

  const queryLower = filters.query?.toLowerCase();
  const userCoords = { lat: profile.lat, lng: profile.lng };
  const results: RestaurantSearchResult[] = [];
  const diagnosticCandidates: Array<{
    dish: typeof schema.dishes.$inferSelect;
    etaMinutes: number;
  }> = [];
  let totalHiddenDiet = 0;
  let totalHiddenAllergen = 0;

  for (const restaurant of candidateRestaurants) {
    const restDishes = dishesByRestaurant.get(restaurant.id) ?? [];
    if (restDishes.length === 0) {
      continue;
    }

    const restCoords = { lat: restaurant.lat, lng: restaurant.lng };
    const distanceKm = Number(
      haversineDistanceKm(userCoords, restCoords).toFixed(2),
    );
    const travelMinutes = computeTravelMinutes(userCoords, restCoords);

    // Descriptions are omitted from search results and never read here.
    const restaurantMatchesQuery = queryLower
      ? restaurant.name.toLowerCase().includes(queryLower) ||
        restaurant.cuisine.toLowerCase().includes(queryLower)
      : false;

    const matchingDishes: DishResult[] = [];
    let hiddenDiet = 0;
    let hiddenAllergen = 0;

    for (const dish of restDishes) {
      const etaMinutes = computeDishEtaMinutes(dish.prepMinutes, travelMinutes);
      const queryMatch =
        !queryLower ||
        restaurantMatchesQuery ||
        dish.name.toLowerCase().includes(queryLower);
      if (queryMatch) {
        diagnosticCandidates.push({ dish, etaMinutes });
      }

      if (
        !matchesDish(
          dish,
          etaMinutes,
          baseFiltersWithoutAllergens,
          restaurantMatchesQuery,
        )
      ) {
        continue;
      }

      const dietCheck = isDishAllowed(profile.diet, {
        veg_type: dish.vegType,
        jain_friendly: dish.jainFriendly,
      });
      if (!dietCheck.ok) {
        hiddenDiet += 1;
        continue;
      }

      if (findAllergenConflicts(profile.allergens, dish.allergens).length > 0) {
        hiddenAllergen += 1;
        continue;
      }

      if (
        matchesDish(dish, etaMinutes, effectiveFilters, restaurantMatchesQuery)
      ) {
        matchingDishes.push(toDishResult(dish, etaMinutes));
      }
    }

    totalHiddenDiet += hiddenDiet;
    totalHiddenAllergen += hiddenAllergen;

    if (matchingDishes.length === 0) {
      continue;
    }

    matchingDishes.sort((a, b) => compareDishes(a, b, filters.sort));

    const bestEtaMinutes = matchingDishes.reduce(
      (min, d) => (d.eta_minutes < min ? d.eta_minutes : min),
      matchingDishes[0]!.eta_minutes,
    );
    const minPrice = matchingDishes.reduce(
      (min, d) => (d.price < min ? d.price : min),
      matchingDishes[0]!.price,
    );
    const cappedDishes =
      filters.maxDishesPerRestaurant !== undefined
        ? matchingDishes.slice(0, filters.maxDishesPerRestaurant)
        : matchingDishes;

    const safeName = presentUntrustedText(restaurant.name, {
      id: restaurant.id,
      cuisine: restaurant.cuisine,
      city: restaurant.city,
      fallbackText: `${restaurant.cuisine} restaurant in ${restaurant.city}.`,
    });

    results.push({
      id: restaurant.id,
      name: safeName.text,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      flagged: safeName.flagged,
      lat: restaurant.lat,
      lng: restaurant.lng,
      rating: restaurant.rating,
      open_hours: restaurant.openHours,
      is_open: restaurant.isOpen,
      price_band: restaurant.priceBand,
      distance_km: distanceKm,
      travel_minutes: travelMinutes,
      best_eta_minutes: bestEtaMinutes,
      min_price: minPrice,
      hidden_for_safety: {
        total: hiddenDiet + hiddenAllergen,
        diet: hiddenDiet,
        allergen: hiddenAllergen,
      },
      matching_dishes: cappedDishes,
    });
  }

  results.sort((a, b) => compareRestaurants(a, b, filters.sort));
  const limited = results.slice(0, filters.limit);

  const diagnostics =
    results.length === 0
      ? computeDiagnostics({
          profileDiet: profile.diet,
          effectiveExclusions,
          cuisineMatches: candidateRestaurants.length,
          closedCount,
          candidates: diagnosticCandidates,
          filters: effectiveFilters,
        })
      : undefined;

  return searchResponseSchema.parse({
    city: profile.city,
    total_restaurants: results.length,
    hidden_for_safety: {
      total: totalHiddenDiet + totalHiddenAllergen,
      diet: totalHiddenDiet,
      allergen: totalHiddenAllergen,
    },
    restaurants: limited,
    ...(diagnostics ? { diagnostics } : {}),
  });
}

export async function getMenu(
  db: TwiggyDb,
  userId: string,
  restaurantId: string,
  rawFilters: MenuFiltersInput = {},
): Promise<MenuResponse> {
  const filters = menuFiltersSchema.parse(rawFilters);
  const profile = await getProfile(db, userId);

  const effectiveExclusions = mergeExcludedAllergens(
    profile.allergens,
    filters.excludeAllergens,
  );
  const spiceBounds = resolveSpiceBounds(filters);
  const effectiveFilters: DishFilterCriteria = {
    ...filters,
    spiceMin: spiceBounds.spiceMin,
    spiceMax: spiceBounds.spiceMax,
    excludeAllergens: effectiveExclusions,
  };
  const baseFiltersWithoutAllergens: DishFilterCriteria = {
    ...filters,
    spiceMin: spiceBounds.spiceMin,
    spiceMax: spiceBounds.spiceMax,
    excludeAllergens: [],
  };

  const [restaurant] = await db
    .select()
    .from(schema.restaurants)
    .where(eq(schema.restaurants.id, restaurantId))
    .limit(1);

  if (!restaurant) {
    throw new AppError(404, "RESTAURANT_NOT_FOUND", "Restaurant not found");
  }

  const userCoords = { lat: profile.lat, lng: profile.lng };
  const restCoords = { lat: restaurant.lat, lng: restaurant.lng };
  const distanceKm = Number(
    haversineDistanceKm(userCoords, restCoords).toFixed(2),
  );
  const travelMinutes = computeTravelMinutes(userCoords, restCoords);

  const restDishes = await db
    .select()
    .from(schema.dishes)
    .where(eq(schema.dishes.restaurantId, restaurant.id));

  const dishes: DishResult[] = [];
  const diagnosticCandidates: Array<{
    dish: typeof schema.dishes.$inferSelect;
    etaMinutes: number;
  }> = [];
  let hiddenDiet = 0;
  let hiddenAllergen = 0;
  const queryLower = filters.query?.toLowerCase();

  for (const dish of restDishes) {
    const etaMinutes = computeDishEtaMinutes(dish.prepMinutes, travelMinutes);
    if (!queryLower || dish.name.toLowerCase().includes(queryLower)) {
      diagnosticCandidates.push({ dish, etaMinutes });
    }

    if (!matchesDish(dish, etaMinutes, baseFiltersWithoutAllergens, false)) {
      continue;
    }

    const dietCheck = isDishAllowed(profile.diet, {
      veg_type: dish.vegType,
      jain_friendly: dish.jainFriendly,
    });
    if (!dietCheck.ok) {
      hiddenDiet += 1;
      continue;
    }

    if (findAllergenConflicts(profile.allergens, dish.allergens).length > 0) {
      hiddenAllergen += 1;
      continue;
    }

    if (matchesDish(dish, etaMinutes, effectiveFilters, false)) {
      dishes.push(toDishResult(dish, etaMinutes));
    }
  }

  dishes.sort((a, b) => compareDishes(a, b, filters.sort));

  const offset = filters.offset ?? 0;
  const sliced =
    filters.limit !== undefined
      ? dishes.slice(offset, offset + filters.limit)
      : dishes.slice(offset);
  const moreNotShown = Math.max(0, dishes.length - (offset + sliced.length));

  const diagnostics =
    dishes.length === 0
      ? computeDiagnostics({
          profileDiet: profile.diet,
          effectiveExclusions,
          cuisineMatches: 1,
          closedCount: restaurant.isOpen ? 0 : 1,
          candidates: diagnosticCandidates,
          filters: effectiveFilters,
        })
      : undefined;

  const safeName = presentUntrustedText(restaurant.name, {
    id: restaurant.id,
    cuisine: restaurant.cuisine,
    city: restaurant.city,
    fallbackText: `${restaurant.cuisine} restaurant in ${restaurant.city}.`,
  });
  const safeDescription = presentUntrustedText(restaurant.description, {
    id: restaurant.id,
    cuisine: restaurant.cuisine,
    city: restaurant.city,
  });

  return menuResponseSchema.parse({
    restaurant: {
      id: restaurant.id,
      name: safeName.text,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: {
        text: safeDescription.text,
        flagged: safeDescription.flagged,
      },
      flagged: safeName.flagged || safeDescription.flagged,
      lat: restaurant.lat,
      lng: restaurant.lng,
      rating: restaurant.rating,
      open_hours: restaurant.openHours,
      is_open: restaurant.isOpen,
      price_band: restaurant.priceBand,
      distance_km: distanceKm,
      travel_minutes: travelMinutes,
    },
    is_open: restaurant.isOpen,
    hidden_for_safety: {
      total: hiddenDiet + hiddenAllergen,
      diet: hiddenDiet,
      allergen: hiddenAllergen,
    },
    total_dishes: dishes.length,
    more_not_shown: moreNotShown,
    offset,
    dishes: sliced,
    ...(diagnostics ? { diagnostics } : {}),
  });
}
