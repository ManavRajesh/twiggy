import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { schema, type TwiggyDb } from "../../src/db";

export interface TestDbContext {
  db: TwiggyDb;
  pglite: PGlite;
  close: () => Promise<void>;
}

export async function createTestDb(): Promise<TestDbContext> {
  const pglite = new PGlite();
  const migrationsDir = path.resolve(process.cwd(), "drizzle");
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const sqlText = await readFile(path.join(migrationsDir, file), "utf8");
    const statements = sqlText
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const statement of statements) {
      await pglite.exec(statement);
    }
  }

  const db = drizzle(pglite, { schema }) as unknown as TwiggyDb;

  return {
    db,
    pglite,
    close: async () => {
      await pglite.close();
    },
  };
}
