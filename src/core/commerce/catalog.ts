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
    if (!textMatches(filters.query, dish.name)) {
      return false;
    }
  }
  return true;
}

const QUERY_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "food",
  "dish",
  "dishes",
  "from",
  "i",
  "in",
  "me",
  "of",
  "order",
  "please",
  "restaurant",
  "restaurants",
  "some",
  "the",
  "to",
  "want",
  "would",
  "you",
]);

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function tokens(value: string): string[] {
  return normalizeText(value).split(/\s+/).filter(Boolean);
}

function tokenSet(value: string): Set<string> {
  const expanded = new Set<string>();
  for (const token of tokens(value)) {
    expanded.add(token);
    if (token.length > 4 && token.endsWith("s")) {
      expanded.add(token.slice(0, -1));
    }
  }
  return expanded;
}

function queryVariants(query: string): string[][] {
  const base = tokens(query);
  if (base[0] === "veg" || base[0] === "vegetarian") {
    const withoutVeg = base.slice(1);
    return withoutVeg.length > 0 ? [base, withoutVeg] : [base];
  }
  return [base];
}

function significantTokens(query: string): string[] {
  return tokens(query).filter(
    (token) => token.length > 1 && !QUERY_STOP_WORDS.has(token),
  );
}

function tokensMatch(
  query: string,
  value: string,
  mode: "all_tokens" | "any_significant_token",
): boolean {
  const valueTokens = tokenSet(value);
  const variants = queryVariants(query);
  if (mode === "all_tokens") {
    return variants.some((variant) => variant.every((token) => valueTokens.has(token)));
  }
  const significant = significantTokens(query);
  return significant.some((token) => valueTokens.has(token));
}

function textMatches(query: string, value: string): boolean {
  const mode = queryVariants(query).some((variant) =>
    variant.every((token) => new Set(tokens(value)).has(token)),
  )
    ? "all_tokens"
    : "any_significant_token";
  return tokensMatch(query, value, mode);
}

function getQueryMode(
  query: string | undefined,
  values: string[],
): "all_tokens" | "any_significant_token" | "none" {
  if (!query) return "none";
  const allMatch = values.some((value) =>
    queryVariants(query).some((variant) => {
      const valueTokens = tokenSet(value);
      return variant.length > 0 && variant.every((token) => valueTokens.has(token));
    }),
  );
  if (allMatch) return "all_tokens";
  return values.some((value) => tokensMatch(query, value, "any_significant_token"))
    ? "any_significant_token"
    : "none";
}

function queryMatches(
  query: string | undefined,
  value: string,
  mode: "all_tokens" | "any_significant_token" | "none",
): boolean {
  return !query || (mode !== "none" && tokensMatch(query, value, mode));
}

function getQueryMatchType(params: {
  query?: string;
  mode: "all_tokens" | "any_significant_token" | "none";
  restaurantName: string;
  cuisine: string;
  dishNames: string[];
}): SearchDiagnostics["query_match_type"] {
  if (!params.query) return "none";
  const queryNormalized = normalizeText(params.query);
  const nameNormalized = normalizeText(params.restaurantName);
  const strippedQuery = queryVariants(params.query)
    .map((variant) => variant.join(" "))
    .find((variant) => variant.length > 0);
  if (
    queryNormalized === nameNormalized ||
    (strippedQuery !== undefined && strippedQuery === nameNormalized)
  ) {
    return "restaurant_name_exact";
  }
  if (queryMatches(params.query, params.restaurantName, params.mode)) {
    return "restaurant_name_partial";
  }
  if (queryMatches(params.query, params.cuisine, params.mode)) {
    return "cuisine";
  }
  if (params.dishNames.some((name) => queryMatches(params.query, name, params.mode))) {
    return "dish";
  }
  return "none";
}

function isDishDietAllowed(
  profileDiet: Diet,
  dish: typeof schema.dishes.$inferSelect,
  filters: DishFilterCriteria,
): boolean {
  return (
    isDishAllowed(profileDiet, {
      veg_type: dish.vegType,
      jain_friendly: dish.jainFriendly,
    }).ok &&
    !(filters.veg === true && dish.vegType !== "veg") &&
    !(filters.jain === true && !dish.jainFriendly)
  );
}

function passesRemainingDishFilters(
  dish: typeof schema.dishes.$inferSelect,
  etaMinutes: number,
  filters: DishFilterCriteria,
): boolean {
  if (filters.maxPrice !== undefined && dish.price > filters.maxPrice) return false;
  if (
    filters.maxEtaMinutes !== undefined &&
    etaMinutes > filters.maxEtaMinutes
  ) {
    return false;
  }
  if (filters.minRating !== undefined && dish.rating < filters.minRating) {
    return false;
  }
  if (filters.spiceMin !== undefined && dish.spiceLevel < filters.spiceMin) {
    return false;
  }
  return !(filters.spiceMax !== undefined && dish.spiceLevel > filters.spiceMax);
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    let diagonal = previous[0] ?? 0;
    previous[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      const above = previous[rightIndex] ?? 0;
      previous[rightIndex] = Math.min(
        above + 1,
        (previous[rightIndex - 1] ?? 0) + 1,
        diagonal + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[right.length] ?? Math.max(left.length, right.length);
}

function closestRestaurantNames(
  query: string | undefined,
  restaurants: Array<typeof schema.restaurants.$inferSelect>,
): string[] {
  if (!query) return [];
  const queryTokens = significantTokens(query);
  return restaurants
    .map((restaurant) => {
      const name = normalizeText(restaurant.name);
      const nameTokens = tokenSet(restaurant.name);
      const overlap = queryTokens.filter((token) => nameTokens.has(token)).length;
      return {
        restaurant,
        overlap,
        distance: editDistance(normalizeText(query), name),
      };
    })
    .sort(
      (a, b) =>
        b.overlap - a.overlap ||
        a.distance - b.distance ||
        b.restaurant.rating - a.restaurant.rating,
    )
    .slice(0, 3)
    .map((item) =>
      presentUntrustedText(item.restaurant.name, {
        id: item.restaurant.id,
        cuisine: item.restaurant.cuisine,
        city: item.restaurant.city,
        fallbackText: `${item.restaurant.cuisine} restaurant in ${item.restaurant.city}.`,
      }).text,
    );
}

function menuDiagnostics(params: {
  profileDiet: Diet;
  effectiveExclusions: Allergen[];
  cityRestaurants: Array<typeof schema.restaurants.$inferSelect>;
  restaurant: typeof schema.restaurants.$inferSelect;
  candidates: Array<{
    dish: typeof schema.dishes.$inferSelect;
    etaMinutes: number;
  }>;
  filters: DishFilterCriteria;
}): SearchDiagnostics {
  let removedByAllergen = 0;
  let removedByDiet = 0;
  let removedByPrice = 0;
  let removedByEta = 0;
  let removedBySpice = 0;
  let removedByRating = 0;
  for (const { dish, etaMinutes } of params.candidates) {
    if (findAllergenConflicts(params.effectiveExclusions, dish.allergens).length) {
      removedByAllergen += 1;
    } else if (!isDishDietAllowed(params.profileDiet, dish, params.filters)) {
      removedByDiet += 1;
    } else if (params.filters.maxPrice !== undefined && dish.price > params.filters.maxPrice) {
      removedByPrice += 1;
    } else if (
      params.filters.maxEtaMinutes !== undefined &&
      etaMinutes > params.filters.maxEtaMinutes
    ) {
      removedByEta += 1;
    } else if (
      (params.filters.spiceMin !== undefined &&
        dish.spiceLevel < params.filters.spiceMin) ||
      (params.filters.spiceMax !== undefined &&
        dish.spiceLevel > params.filters.spiceMax)
    ) {
      removedBySpice += 1;
    } else if (params.filters.minRating !== undefined && dish.rating < params.filters.minRating) {
      removedByRating += 1;
    }
  }
  const cuisineNames = [
    ...new Set(
      params.cityRestaurants
        .filter((cityRestaurant) => cityRestaurant.isOpen)
        .map((cityRestaurant) => cityRestaurant.cuisine),
    ),
  ].sort();
  const query = params.filters.query;
  const mode = query
    ? getQueryMode(
        query,
        params.cityRestaurants.flatMap((cityRestaurant) => [
          cityRestaurant.name,
          cityRestaurant.cuisine,
          ...params.candidates.map((candidate) => candidate.dish.name),
        ]),
      )
    : "none";
  const restaurantQueryMatches = params.cityRestaurants.filter(
    (cityRestaurant) =>
      query &&
      (queryMatches(query, cityRestaurant.name, mode) ||
        queryMatches(query, cityRestaurant.cuisine, mode)),
  );
  const queryMatchType = getQueryMatchType({
    query,
    mode,
    restaurantName: params.restaurant.name,
    cuisine: params.restaurant.cuisine,
    dishNames: params.candidates.map((candidate) => candidate.dish.name),
  });
  return {
    restaurants_in_city_open: params.cityRestaurants.filter(
      (cityRestaurant) => cityRestaurant.isOpen,
    ).length,
    restaurants_matching_query: restaurantQueryMatches.length,
    dishes_matching_query: params.candidates.length,
    removed_by_allergen: removedByAllergen,
    removed_by_diet: removedByDiet,
    removed_by_price: removedByPrice,
    removed_by_eta: removedByEta,
    removed_by_spice: removedBySpice,
    removed_by_rating: removedByRating,
    removed_by_closed: params.restaurant.isOpen ? 0 : 1,
    available_cuisines_in_city: cuisineNames,
    closest_restaurant_names: closestRestaurantNames(
      query,
      params.cityRestaurants,
    ),
    query_match_type: queryMatchType,
    query_match_mode: mode,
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
  const queryForMatch = filters.query ?? filters.cuisine;
  const impliedVeg =
    filters.query !== undefined &&
    /^(veg|vegetarian)\b/i.test(filters.query.trim());
  const effectiveFilters: DishFilterCriteria = {
    ...filters,
    veg: filters.veg ?? (impliedVeg ? true : undefined),
    spiceMin: spiceBounds.spiceMin,
    spiceMax: spiceBounds.spiceMax,
    excludeAllergens: effectiveExclusions,
  };
  const allCityRestaurants = await db
    .select()
    .from(schema.restaurants)
    .where(eq(schema.restaurants.city, profile.city));
  const availableCuisinesInCity = [
    ...new Set(
      allCityRestaurants.filter((r) => r.isOpen).map((r) => r.cuisine),
    ),
  ].sort();
  const restaurantIds = allCityRestaurants.map((r) => r.id);
  const allDishes =
    restaurantIds.length > 0
      ? await db
          .select()
          .from(schema.dishes)
          .where(inArray(schema.dishes.restaurantId, restaurantIds))
      : [];
  const dishesByRestaurant = new Map<
    string,
    Array<typeof schema.dishes.$inferSelect>
  >();
  for (const dish of allDishes) {
    const bucket = dishesByRestaurant.get(dish.restaurantId);
    if (bucket) bucket.push(dish);
    else dishesByRestaurant.set(dish.restaurantId, [dish]);
  }

  const searchValues = [
    ...allCityRestaurants.flatMap((restaurant) => [
      restaurant.name,
      restaurant.cuisine,
    ]),
    ...allDishes.map((dish) => dish.name),
  ];
  const queryMatchMode = queryForMatch
    ? getQueryMode(queryForMatch, searchValues)
    : "none";
  const cuisineMode = filters.cuisine
    ? getQueryMode(filters.cuisine, allCityRestaurants.map((r) => r.cuisine))
    : "none";
  const queryMode = filters.query ? queryMatchMode : cuisineMode;

  const queryRestaurantMatches = new Map<string, boolean>();
  const queryDishMatches = new Map<string, boolean>();
  for (const restaurant of allCityRestaurants) {
    queryRestaurantMatches.set(
      restaurant.id,
      Boolean(
        queryForMatch &&
          (queryMatches(queryForMatch, restaurant.name, queryMode) ||
            queryMatches(queryForMatch, restaurant.cuisine, queryMode)),
      ),
    );
  }
  for (const dish of allDishes) {
    queryDishMatches.set(
      dish.id,
      Boolean(queryForMatch && queryMatches(queryForMatch, dish.name, queryMode)),
    );
  }

  const matchingRestaurantIds = new Set<string>();
  for (const restaurant of allCityRestaurants) {
    const queryMatch =
      !filters.query ||
      queryRestaurantMatches.get(restaurant.id) ||
      (dishesByRestaurant.get(restaurant.id) ?? []).some((dish) =>
        queryDishMatches.get(dish.id),
      );
    const cuisineMatch =
      !filters.cuisine ||
      (cuisineMode !== "none" &&
        tokensMatch(filters.cuisine, restaurant.cuisine, cuisineMode));
    if (queryMatch && cuisineMatch) matchingRestaurantIds.add(restaurant.id);
  }

  const queryMatchType = queryForMatch
    ? (() => {
        const types = allCityRestaurants.map((restaurant) =>
          getQueryMatchType({
            query: queryForMatch,
            mode: queryMode,
            restaurantName: restaurant.name,
            cuisine: restaurant.cuisine,
            dishNames: (dishesByRestaurant.get(restaurant.id) ?? []).map(
              (dish) => dish.name,
            ),
          }),
        );
        const priority: SearchDiagnostics["query_match_type"][] = [
          "restaurant_name_exact",
          "restaurant_name_partial",
          "cuisine",
          "dish",
          "none",
        ];
        return (
          priority.find((type) => types.includes(type)) ?? "none"
        );
      })()
    : "none";

  const restaurantsMatchingQuery = allCityRestaurants.filter((restaurant) =>
    queryRestaurantMatches.get(restaurant.id),
  ).length;
  const dishesMatchingQuery = allDishes.filter((dish) =>
    queryDishMatches.get(dish.id),
  ).length;

  const matchingRestaurants = allCityRestaurants.filter((restaurant) =>
    matchingRestaurantIds.has(restaurant.id),
  );
  const closedCount = filters.includeClosed
    ? 0
    : matchingRestaurants.filter((restaurant) => !restaurant.isOpen).length;
  const candidateRestaurants = filters.includeClosed
    ? matchingRestaurants
    : matchingRestaurants.filter((restaurant) => restaurant.isOpen);

  // Constraints are applied after matching over the complete city catalog.
  const userCoords = { lat: profile.lat, lng: profile.lng };
  const results: RestaurantSearchResult[] = [];
  const cityRows: Array<{
    restaurant: (typeof allCityRestaurants)[number];
    dish: typeof schema.dishes.$inferSelect;
    etaMinutes: number;
    travelMinutes: number;
    distanceKm: number;
  }> = [];
  for (const restaurant of allCityRestaurants) {
    const restCoords = { lat: restaurant.lat, lng: restaurant.lng };
    const distanceKm = Number(
      haversineDistanceKm(userCoords, restCoords).toFixed(2),
    );
    const travelMinutes = computeTravelMinutes(userCoords, restCoords);
    for (const dish of dishesByRestaurant.get(restaurant.id) ?? []) {
      cityRows.push({
        restaurant,
        dish,
        etaMinutes: computeDishEtaMinutes(dish.prepMinutes, travelMinutes),
        travelMinutes,
        distanceKm,
      });
    }
  }
  let totalHiddenDiet = 0;
  let totalHiddenAllergen = 0;
  let removedByAllergen = 0;
  let removedByDiet = 0;
  let removedByPrice = 0;
  let removedByEta = 0;
  let removedBySpice = 0;
  let removedByRating = 0;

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
    const matchingDishes: DishResult[] = [];
    let hiddenDiet = 0;
    let hiddenAllergen = 0;

    for (const dish of restDishes) {
      const etaMinutes = computeDishEtaMinutes(dish.prepMinutes, travelMinutes);
      const restaurantMatches = queryRestaurantMatches.get(restaurant.id) ?? false;
      const dishMatches = queryDishMatches.get(dish.id) ?? false;
      if (filters.query && !restaurantMatches && !dishMatches) continue;
      if (
        filters.cuisine &&
        (cuisineMode === "none" ||
          !tokensMatch(filters.cuisine, restaurant.cuisine, cuisineMode))
      ) {
        continue;
      }
      if (findAllergenConflicts(effectiveExclusions, dish.allergens).length > 0) {
        removedByAllergen += 1;
        hiddenAllergen += 1;
        continue;
      }
      if (!isDishDietAllowed(profile.diet, dish, effectiveFilters)) {
        removedByDiet += 1;
        hiddenDiet += 1;
        continue;
      }
      if (filters.maxPrice !== undefined && dish.price > filters.maxPrice) {
        removedByPrice += 1;
        continue;
      }
      if (filters.maxEtaMinutes !== undefined && etaMinutes > filters.maxEtaMinutes) {
        removedByEta += 1;
        continue;
      }
      if (
        (effectiveFilters.spiceMin !== undefined &&
          dish.spiceLevel < effectiveFilters.spiceMin) ||
        (effectiveFilters.spiceMax !== undefined &&
          dish.spiceLevel > effectiveFilters.spiceMax)
      ) {
        removedBySpice += 1;
        continue;
      }
      if (filters.minRating !== undefined && dish.rating < filters.minRating) {
        removedByRating += 1;
        continue;
      }
      matchingDishes.push(toDishResult(dish, etaMinutes));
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
  const diagnostics: SearchDiagnostics = {
    restaurants_in_city_open: allCityRestaurants.filter((r) => r.isOpen).length,
    restaurants_matching_query: restaurantsMatchingQuery,
    dishes_matching_query: dishesMatchingQuery,
    removed_by_allergen: removedByAllergen,
    removed_by_diet: removedByDiet,
    removed_by_price: removedByPrice,
    removed_by_eta: removedByEta,
    removed_by_spice: removedBySpice,
    removed_by_rating: removedByRating,
    removed_by_closed: closedCount,
    available_cuisines_in_city: availableCuisinesInCity,
    closest_restaurant_names: closestRestaurantNames(
      queryForMatch,
      allCityRestaurants.filter((restaurant) => {
        const type = getQueryMatchType({
          query: queryForMatch,
          mode: queryMode,
          restaurantName: restaurant.name,
          cuisine: restaurant.cuisine,
          dishNames: (dishesByRestaurant.get(restaurant.id) ?? []).map(
            (dish) => dish.name,
          ),
        });
        return type !== "restaurant_name_exact";
      }),
    ),
    query_match_type: queryMatchType,
    query_match_mode: queryMode,
  };

  let safeAlternatives:
    | Array<{
        restaurant_id: string;
        restaurant_name: string;
        cuisine: string;
        restaurant_rating: number;
        dish_id: string;
        dish_name: string;
        price: number;
        eta_minutes: number;
      }>
    | undefined;
  if (results.length === 0) {
    const alternativeFilters: DishFilterCriteria = {
      ...effectiveFilters,
      query: undefined,
    };
    const queryTerms = queryForMatch ? significantTokens(queryForMatch) : [];
    const ranked = cityRows
      .filter(({ restaurant }) => restaurant.isOpen)
      .filter(({ dish, etaMinutes }) => {
        if (findAllergenConflicts(effectiveExclusions, dish.allergens).length > 0) {
          return false;
        }
        if (!isDishDietAllowed(profile.diet, dish, alternativeFilters)) return false;
        return passesRemainingDishFilters(dish, etaMinutes, alternativeFilters);
      })
      .map((row) => {
        const normalizedDish = tokenSet(row.dish.name);
        const nameOverlap = queryTerms.filter((token) =>
          normalizedDish.has(token),
        ).length;
        const cuisineOverlap = queryTerms.some((token) =>
          tokenSet(row.restaurant.cuisine).has(token),
        );
        return {
          ...row,
          nameOverlap,
          cuisineOverlap,
          restaurantName: presentUntrustedText(row.restaurant.name, {
            id: row.restaurant.id,
            cuisine: row.restaurant.cuisine,
            city: row.restaurant.city,
            fallbackText: `${row.restaurant.cuisine} restaurant in ${row.restaurant.city}.`,
          }).text,
          dishName: presentUntrustedText(row.dish.name, {
            id: row.dish.id,
            fallbackText: row.dish.id,
          }).text,
        };
      })
      .sort(
        (a, b) =>
          Number(b.cuisineOverlap) - Number(a.cuisineOverlap) ||
          b.nameOverlap - a.nameOverlap ||
          b.restaurant.rating - a.restaurant.rating ||
          b.dish.rating - a.dish.rating ||
          a.dish.id.localeCompare(b.dish.id),
      )
      .slice(0, 3);
    safeAlternatives = ranked.map((row) => ({
      restaurant_id: row.restaurant.id,
      restaurant_name: row.restaurantName,
      cuisine: row.restaurant.cuisine,
      restaurant_rating: row.restaurant.rating,
      dish_id: row.dish.id,
      dish_name: row.dishName,
      price: row.dish.price,
      eta_minutes: row.etaMinutes,
    }));
  }

  return searchResponseSchema.parse({
    city: profile.city,
    total_restaurants: results.length,
    hidden_for_safety: {
      total: totalHiddenDiet + totalHiddenAllergen,
      diet: totalHiddenDiet,
      allergen: totalHiddenAllergen,
    },
    restaurants: limited,
    query_match_type: queryMatchType,
    ...(safeAlternatives ? { safe_alternatives: safeAlternatives } : {}),
    diagnostics,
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
  const cityRestaurants = await db
    .select()
    .from(schema.restaurants)
    .where(eq(schema.restaurants.city, restaurant.city));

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
  const query = filters.query;

  for (const dish of restDishes) {
    const etaMinutes = computeDishEtaMinutes(dish.prepMinutes, travelMinutes);
    if (!query || textMatches(query, dish.name)) {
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
      ? menuDiagnostics({
          profileDiet: profile.diet,
          effectiveExclusions,
          cityRestaurants,
          restaurant,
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
