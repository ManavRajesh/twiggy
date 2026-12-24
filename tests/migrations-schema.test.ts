import path from "node:path";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { getTableColumns, getTableName } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { schema } from "../src/db";
import { baselineExistingSchema } from "../src/db/migration-baseline";
import { getSchemaMigrationStatus } from "../src/db/migration-status";
import { createTestDb } from "./helpers/pglite-db";

describe("Drizzle migrations", () => {
  it("create every declared table and column with matching nullability", async () => {
    const ctx = await createTestDb();
    try {
      const declaredTables = (Object.values(schema) as unknown[]).filter(
        (value): value is PgTable => value instanceof PgTable,
      );
      const tableRows = await ctx.pglite.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
      );
      const actualTableNames = tableRows.rows
        .map((row) => row.table_name)
        .sort();
      const declaredTableNames = declaredTables
        .map((table) => getTableName(table))
        .sort();

      expect(actualTableNames).toEqual(declaredTableNames);

      for (const table of declaredTables) {
        const tableName = getTableName(table);
        const columnRows = await ctx.pglite.query<{
          column_name: string;
          is_nullable: "YES" | "NO";
        }>(
          `SELECT column_name, is_nullable FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1`,
          [tableName],
        );
        const actualColumns = new Map(
          columnRows.rows.map((row) => [row.column_name, row.is_nullable]),
        );
        const declaredColumns = Object.values(getTableColumns(table));

        expect([...actualColumns.keys()].sort()).toEqual(
          declaredColumns.map((column) => column.name).sort(),
        );
        for (const column of declaredColumns) {
          expect(actualColumns.get(column.name)).toBe(
            column.notNull ? "NO" : "YES",
          );
        }
      }

      await expect(getSchemaMigrationStatus(ctx.db)).resolves.toEqual({
        migrationsApplied: 4,
        upToDate: true,
      });
    } finally {
      await ctx.close();
    }
  }, 30_000);

  it("baselines an exact pre-provider schema and applies nullable columns without losing rows", async () => {
    const ctx = await createTestDb();
    try {
      await ctx.db.insert(schema.users).values({
        id: "baseline-user",
        email: "baseline@example.test",
        passwordHash: "unused",
        name: "Baseline",
      });
      await ctx.db.insert(schema.conversations).values({
        id: "baseline-conversation",
        userId: "baseline-user",
      });
      await ctx.db.insert(schema.chatMessages).values({
        id: "baseline-message",
        conversationId: "baseline-conversation",
        userId: "baseline-user",
        role: "assistant",
        content: "Existing row",
      });
      await ctx.pglite.exec(
        `ALTER TABLE chat_messages DROP COLUMN provider;
         ALTER TABLE chat_messages DROP COLUMN model;
         DROP SCHEMA drizzle CASCADE;`,
      );

      await expect(baselineExistingSchema(ctx.db)).resolves.toBe(3);
      const migrationDb = drizzle(ctx.pglite, { schema });
      await migrate(migrationDb, {
        migrationsFolder: path.resolve(process.cwd(), "drizzle"),
      });

      const existingMessage = await ctx.pglite.query<{
        content: string;
        provider: string | null;
        model: string | null;
      }>(
        `SELECT content, provider, model FROM chat_messages WHERE id = $1`,
        ["baseline-message"],
      );
      expect(existingMessage.rows).toEqual([
        { content: "Existing row", provider: null, model: null },
      ]);
      await expect(getSchemaMigrationStatus(ctx.db)).resolves.toEqual({
        migrationsApplied: 4,
        upToDate: true,
      });
    } finally {
      await ctx.close();
    }
  }, 30_000);
});
