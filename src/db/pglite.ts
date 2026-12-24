import path from "node:path";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { PGlite } from "@electric-sql/pglite";
import { schema, type TwiggyDb } from "./index";

export async function createMigratedPgliteDb(
  pglite: PGlite,
): Promise<TwiggyDb> {
  const db = drizzle(pglite, { schema });
  await migrate(db, {
    migrationsFolder: path.resolve(process.cwd(), "drizzle"),
  });
  return db as unknown as TwiggyDb;
}
