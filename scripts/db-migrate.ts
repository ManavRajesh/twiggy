import "dotenv/config";
import path from "node:path";
import { migrate } from "drizzle-orm/neon-serverless/migrator";
import { closeDb, getNeonDb } from "../src/db";
import { getSchemaMigrationStatus } from "../src/db/migration-status";
import { baselineExistingSchema } from "../src/db/migration-baseline";

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must point to the database being migrated.");
  }

  const db = getNeonDb();
  try {
    const baselineCount = await baselineExistingSchema(db);
    if (baselineCount > 0) {
      console.log(
        `[db:migrate] Verified existing schema against migration ${String(baselineCount - 1).padStart(4, "0")}; recorded baseline without changing application tables.`,
      );
    }
    await migrate(db, {
      migrationsFolder: path.resolve(process.cwd(), "drizzle"),
    });
    const status = await getSchemaMigrationStatus(db);
    if (!status.upToDate) {
      throw new Error(
        `Migration finished but schema is still behind (${status.migrationsApplied} migrations applied).`,
      );
    }
    console.log(
      `[db:migrate] Applied schema is current (${status.migrationsApplied} migrations).`,
    );
  } finally {
    await closeDb();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[db:migrate] ${message}`);
  process.exitCode = 1;
});
