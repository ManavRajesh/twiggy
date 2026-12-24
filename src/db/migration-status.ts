import { sql } from "drizzle-orm";
import migrationJournal from "../../drizzle/meta/_journal.json";
import type { TwiggyDb } from "./index";

export interface SchemaMigrationStatus {
  migrationsApplied: number;
  upToDate: boolean;
}

export async function getSchemaMigrationStatus(
  db: TwiggyDb,
): Promise<SchemaMigrationStatus> {
  const result = await db.execute(sql`
    SELECT count(*)::integer AS migrations_applied,
      max(created_at)::text AS latest_migration
    FROM drizzle.__drizzle_migrations
  `);
  if (
    !result ||
    typeof result !== "object" ||
    !("rows" in result) ||
    !Array.isArray(result.rows)
  ) {
    throw new Error("Database returned an invalid migration status result");
  }
  const firstRow: unknown = result.rows[0];
  if (!firstRow || typeof firstRow !== "object") {
    throw new Error("Database returned no migration status row");
  }
  const row = firstRow as Record<string, unknown>;
  const appliedValue = row.migrations_applied;
  const latestValue = row.latest_migration;
  const migrationsApplied = Number(appliedValue ?? 0);
  const expectedLatest = migrationJournal.entries.at(-1)?.when ?? null;
  const latestApplied =
    typeof latestValue === "string" ? Number(latestValue) : null;

  return {
    migrationsApplied,
    upToDate:
      migrationsApplied === migrationJournal.entries.length &&
      latestApplied === expectedLatest,
  };
}
