import { PGlite } from "@electric-sql/pglite";
import { createMigratedPgliteDb } from "../../src/db/pglite";
import type { TwiggyDb } from "../../src/db";

export interface TestDbContext {
  db: TwiggyDb;
  pglite: PGlite;
  close: () => Promise<void>;
}

export async function createTestDb(): Promise<TestDbContext> {
  const pglite = new PGlite();
  const db = await createMigratedPgliteDb(pglite);

  return {
    db,
    pglite,
    close: async () => {
      await pglite.close();
    },
  };
}
