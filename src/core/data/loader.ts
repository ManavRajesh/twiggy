import { readFile } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import {
  dishSchema,
  intentSchema,
  restaurantSchema,
  strictReadmeDishSchema,
  type Dish,
  type Intent,
  type Restaurant,
} from "./schemas";

export interface ValidationFailure {
  file: string;
  index: number;
  id: string | number | null;
  issues: Array<{ path: string; message: string }>;
}

export interface CollectionLoadResult<T> {
  items: T[];
  totalRows: number;
  failures: ValidationFailure[];
}

export interface DatasetLoadResult {
  restaurants: CollectionLoadResult<Restaurant>;
  dishes: CollectionLoadResult<Dish>;
  intents: CollectionLoadResult<Intent>;
  integrity: {
    duplicateRestaurantIds: string[];
    duplicateDishIds: string[];
    duplicateIntentIds: number[];
    orphanDishes: Array<{ id: string; restaurant_id: string }>;
  };
  readmeSpecDiscrepancies: {
    dishesWithSpiceLevelZero: number;
    sampleSpiceLevelZeroIds: string[];
    strictSpiceValidationFailures: number;
  };
}

function extractRowId(row: unknown): string | number | null {
  if (typeof row === "object" && row !== null && "id" in row) {
    const id = (row as { id: unknown }).id;
    if (typeof id === "string" || typeof id === "number") {
      return id;
    }
  }
  return null;
}

export function validateRows<T>(
  file: string,
  rows: unknown,
  schema: z.ZodType<T>,
): CollectionLoadResult<T> {
  if (!Array.isArray(rows)) {
    return {
      items: [],
      totalRows: 0,
      failures: [
        {
          file,
          index: -1,
          id: null,
          issues: [{ path: "", message: "Expected top-level JSON array" }],
        },
      ],
    };
  }

  const items: T[] = [];
  const failures: ValidationFailure[] = [];

  rows.forEach((row, index) => {
    const parsed = schema.safeParse(row);
    if (parsed.success) {
      items.push(parsed.data);
    } else {
      failures.push({
        file,
        index,
        id: extractRowId(row),
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
    }
  });

  return { items, totalRows: rows.length, failures };
}

function findDuplicates<T extends string | number>(values: T[]): T[] {
  const seen = new Set<T>();
  const duplicates = new Set<T>();
  for (const value of values) {
    if (seen.has(value)) {
      duplicates.add(value);
    } else {
      seen.add(value);
    }
  }
  return [...duplicates];
}

async function readJsonFile(filePath: string): Promise<unknown> {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw) as unknown;
}

export async function loadDataset(
  dataDir: string = path.resolve(process.cwd(), "data"),
): Promise<DatasetLoadResult> {
  const [rawRestaurants, rawDishes, rawIntents] = await Promise.all([
    readJsonFile(path.join(dataDir, "restaurants.json")),
    readJsonFile(path.join(dataDir, "dishes.json")),
    readJsonFile(path.join(dataDir, "intents.json")),
  ]);

  const restaurants = validateRows("restaurants.json", rawRestaurants, restaurantSchema);
  const dishes = validateRows("dishes.json", rawDishes, dishSchema);
  const intents = validateRows("intents.json", rawIntents, intentSchema);

  const strictDishes = validateRows(
    "dishes.json",
    rawDishes,
    strictReadmeDishSchema,
  );

  const restaurantIds = new Set(restaurants.items.map((r) => r.id));
  const orphanDishes = dishes.items
    .filter((dish) => !restaurantIds.has(dish.restaurant_id))
    .map((dish) => ({ id: dish.id, restaurant_id: dish.restaurant_id }));

  const zeroSpiceDishes = dishes.items.filter((dish) => dish.spice_level === 0);

  return {
    restaurants,
    dishes,
    intents,
    integrity: {
      duplicateRestaurantIds: findDuplicates(restaurants.items.map((r) => r.id)),
      duplicateDishIds: findDuplicates(dishes.items.map((d) => d.id)),
      duplicateIntentIds: findDuplicates(intents.items.map((i) => i.id)),
      orphanDishes,
    },
    readmeSpecDiscrepancies: {
      dishesWithSpiceLevelZero: zeroSpiceDishes.length,
      sampleSpiceLevelZeroIds: zeroSpiceDishes.slice(0, 10).map((d) => d.id),
      strictSpiceValidationFailures: strictDishes.failures.length,
    },
  };
}
