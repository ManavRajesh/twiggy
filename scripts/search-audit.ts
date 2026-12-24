import { readFile } from "node:fs/promises";
import { createTestDb } from "../tests/helpers/pglite-db";
import { signupUser } from "../src/core/auth/service";
import { searchRestaurants } from "../src/core/commerce/catalog";
import { seedCatalog } from "../src/db/seed";

interface RestaurantData {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  is_open: boolean;
}

interface DishData {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
}

const QUERIES = [
  "biryani",
  "paneer biryani",
  "veg biryani",
  "chinese",
  "noodles",
  "fried rice",
  "egg fried rice",
  "prawn curry",
  "paneer",
  "dosa",
  "dessert",
  "pizza",
  "burger",
];

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function legacySubstringCounts(
  query: string,
  city: string,
  veg: boolean,
  restaurants: RestaurantData[],
  dishes: DishData[],
): { restaurants: number; dishes: number } {
  const normalizedQuery = normalize(query);
  const cityRestaurants = restaurants.filter((restaurant) => restaurant.city === city);
  const restaurantDishMap = new Map<string, DishData[]>();
  for (const dish of dishes) {
    const current = restaurantDishMap.get(dish.restaurant_id) ?? [];
    current.push(dish);
    restaurantDishMap.set(dish.restaurant_id, current);
  }

  let dishCount = 0;
  let restaurantCount = 0;
  for (const restaurant of cityRestaurants) {
    if (!restaurant.is_open) continue;
    const restaurantMatched =
      normalize(restaurant.name).includes(normalizedQuery) ||
      normalize(restaurant.cuisine).includes(normalizedQuery);
    const found = (restaurantDishMap.get(restaurant.id) ?? []).filter((dish) => {
      if (veg && dish.veg_type !== "veg") return false;
      return (
        restaurantMatched || normalize(dish.name).includes(normalizedQuery)
      );
    });
    if (found.length > 0) {
      restaurantCount += 1;
      dishCount += found.length;
    }
  }
  return { restaurants: restaurantCount, dishes: dishCount };
}

function directDishTokenCounts(
  query: string,
  city: string,
  restaurants: RestaurantData[],
  dishes: DishData[],
): Array<{ token: string; count: number }> {
  const cityRestaurantIds = new Set(
    restaurants
      .filter((restaurant) => restaurant.city === city)
      .map((restaurant) => restaurant.id),
  );
  const queryTokens = normalize(query).split(/\s+/).filter(Boolean);
  return queryTokens.map((token) => ({
    token,
    count: dishes.filter((dish) => {
      if (!cityRestaurantIds.has(dish.restaurant_id)) return false;
      const dishTokens = new Set(
        normalize(dish.name).split(/\s+/).filter(Boolean),
      );
      return dishTokens.has(token);
    }).length,
  }));
}

async function main() {
  const [restaurants, dishes] = await Promise.all([
    readFile(new URL("../data/restaurants.json", import.meta.url), "utf8").then(
      (contents) => JSON.parse(contents) as RestaurantData[],
    ),
    readFile(new URL("../data/dishes.json", import.meta.url), "utf8").then(
      (contents) => JSON.parse(contents) as DishData[],
    ),
  ]);
  const cities = [...new Set(restaurants.map((restaurant) => restaurant.city))].sort();
  const dbContext = await createTestDb();

  try {
    await seedCatalog(dbContext.db);
    console.log(
      "city | diet | query | before legacy substring R/D | after token search R/D | cuisine matches | catalog dish-name token counts | query mode | removed A/D/P/E/S/C | zero-result flag",
    );
    for (const [cityIndex, city] of cities.entries()) {
      for (const veg of [true, false]) {
        const user = await signupUser(dbContext.db, {
          email: `search-audit-${cityIndex}-${veg ? "veg" : "nonveg"}@example.test`,
          password: "search-audit-password",
          name: "Search Audit",
          city,
          diet: veg ? "veg" : "nonveg",
          allergens: [],
        });

        for (const query of QUERIES) {
          const before = legacySubstringCounts(
            query,
            city,
            veg,
            restaurants,
            dishes,
          );
          const result = await searchRestaurants(dbContext.db, user.user.id, {
            query,
            limit: 100,
          });
          const dishesReturned = result.restaurants.reduce(
            (total, restaurant) => total + restaurant.matching_dishes.length,
            0,
          );
          const cuisineMatches = restaurants.filter(
            (restaurant) =>
              restaurant.city === city &&
              restaurant.is_open &&
              normalize(restaurant.cuisine).includes(normalize(query)),
          ).length;
          const directMatches = directDishTokenCounts(
            query,
            city,
            restaurants,
            dishes,
          );
          const hasCatalogMatch = directMatches.some(
            (match) => match.count > 0,
          );
          const zeroResultFlag =
            hasCatalogMatch && result.total_restaurants === 0 ? "FLAG" : "";
          const diagnostics = result.diagnostics;
          const removed = [
            diagnostics.removed_by_allergen,
            diagnostics.removed_by_diet,
            diagnostics.removed_by_price,
            diagnostics.removed_by_eta,
            diagnostics.removed_by_spice,
            diagnostics.removed_by_closed,
          ].join("/");
          console.log(
            `${city} | ${veg ? "veg" : "nonveg"} | ${query} | ${before.restaurants}/${before.dishes} | ${result.total_restaurants}/${dishesReturned} | ${cuisineMatches} | ${directMatches.map((match) => `${match.token}:${match.count}`).join(",")} | ${result.diagnostics.query_match_mode} | ${removed} | ${zeroResultFlag}`,
          );
        }
      }
    }
  } finally {
    await dbContext.close();
  }
}

main().catch((error: unknown) => {
  console.error("Search audit failed:", error);
  process.exitCode = 1;
});
