import "dotenv/config";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { count, sql } from "drizzle-orm";
import { loadDataset } from "../core/data/loader";
import { closeDb, getDb, schema, type TwiggyDb } from "./index";

export interface SeedResult {
  restaurantsLoaded: number;
  dishesLoaded: number;
  restaurantsInDb: number;
  dishesInDb: number;
}

const DISH_BATCH_SIZE = 250;

export async function seedCatalog(
  db: TwiggyDb,
  dataDir?: string,
): Promise<SeedResult> {
  const dataset = await loadDataset(dataDir);

  if (dataset.restaurants.failures.length > 0) {
    throw new Error(
      `Restaurant validation failed (${dataset.restaurants.failures.length} rows)`,
    );
  }
  if (dataset.dishes.failures.length > 0) {
    throw new Error(
      `Dish validation failed (${dataset.dishes.failures.length} rows)`,
    );
  }
  if (dataset.integrity.orphanDishes.length > 0) {
    throw new Error(
      `Orphan dishes detected (${dataset.integrity.orphanDishes.length} rows)`,
    );
  }

  await db.transaction(async (tx) => {
    await tx
      .insert(schema.restaurants)
      .values(
        dataset.restaurants.items.map((r) => ({
          id: r.id,
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          description: r.description,
          lat: r.lat,
          lng: r.lng,
          rating: r.rating,
          openHours: r.open_hours,
          isOpen: r.is_open,
          priceBand: r.price_band,
        })),
      )
      .onConflictDoUpdate({
        target: schema.restaurants.id,
        set: {
          name: sql`excluded.name`,
          city: sql`excluded.city`,
          cuisine: sql`excluded.cuisine`,
          description: sql`excluded.description`,
          lat: sql`excluded.lat`,
          lng: sql`excluded.lng`,
          rating: sql`excluded.rating`,
          openHours: sql`excluded.open_hours`,
          isOpen: sql`excluded.is_open`,
          priceBand: sql`excluded.price_band`,
        },
      });

    for (let i = 0; i < dataset.dishes.items.length; i += DISH_BATCH_SIZE) {
      const batch = dataset.dishes.items.slice(i, i + DISH_BATCH_SIZE);
      await tx
        .insert(schema.dishes)
        .values(
          batch.map((d) => ({
            id: d.id,
            restaurantId: d.restaurant_id,
            name: d.name,
            vegType: d.veg_type,
            jainFriendly: d.jain_friendly,
            spiceLevel: d.spice_level,
            allergens: d.allergens,
            price: d.price,
            prepMinutes: d.prep_minutes,
            rating: d.rating,
          })),
        )
        .onConflictDoUpdate({
          target: schema.dishes.id,
          set: {
            restaurantId: sql`excluded.restaurant_id`,
            name: sql`excluded.name`,
            vegType: sql`excluded.veg_type`,
            jainFriendly: sql`excluded.jain_friendly`,
            spiceLevel: sql`excluded.spice_level`,
            allergens: sql`excluded.allergens`,
            price: sql`excluded.price`,
            prepMinutes: sql`excluded.prep_minutes`,
            rating: sql`excluded.rating`,
          },
        });
    }
  });

  const [restaurantCountRow] = await db
    .select({ value: count() })
    .from(schema.restaurants);
  const [dishCountRow] = await db
    .select({ value: count() })
    .from(schema.dishes);

  const restaurantsInDb = restaurantCountRow?.value ?? 0;
  const dishesInDb = dishCountRow?.value ?? 0;

  if (restaurantsInDb !== dataset.restaurants.items.length) {
    throw new Error(
      `Restaurant count mismatch after seed: expected ${dataset.restaurants.items.length}, got ${restaurantsInDb}`,
    );
  }
  if (dishesInDb !== dataset.dishes.items.length) {
    throw new Error(
      `Dish count mismatch after seed: expected ${dataset.dishes.items.length}, got ${dishesInDb}`,
    );
  }

  return {
    restaurantsLoaded: dataset.restaurants.items.length,
    dishesLoaded: dataset.dishes.items.length,
    restaurantsInDb,
    dishesInDb,
  };
}

async function main() {
  try {
    const db = getDb();
    const result = await seedCatalog(db);
    console.log(
      `Seed complete: restaurants=${result.restaurantsInDb} (loaded ${result.restaurantsLoaded}), dishes=${result.dishesInDb} (loaded ${result.dishesLoaded})`,
    );
  } finally {
    await closeDb();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("Seed failed:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
