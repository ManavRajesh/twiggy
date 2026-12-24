import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import snapshot0002Json from "../../drizzle/meta/0002_snapshot.json";
import snapshot0003Json from "../../drizzle/meta/0003_snapshot.json";
import migrationJournal from "../../drizzle/meta/_journal.json";
import type { TwiggyDb } from "./index";

interface SnapshotColumn {
  name: string;
  type: string;
  notNull: boolean;
}

interface SchemaSnapshot {
  tables: Record<
    string,
    { name: string; columns: Record<string, SnapshotColumn> }
  >;
}

interface ActualColumn extends Record<string, unknown> {
  table_name: string;
  column_name: string;
  udt_name: string;
  data_type: string;
  is_nullable: string;
}

const snapshots: Array<{ migrationCount: number; snapshot: SchemaSnapshot }> = [
  {
    migrationCount: 3,
    snapshot: snapshot0002Json as SchemaSnapshot,
  },
  {
    migrationCount: 4,
    snapshot: snapshot0003Json as SchemaSnapshot,
  },
];

async function queryRows<T extends Record<string, unknown>>(
  db: Pick<TwiggyDb, "execute">,
  query: ReturnType<typeof sql>,
): Promise<T[]> {
  const result = await db.execute(query);
  if (
    !result ||
    typeof result !== "object" ||
    !("rows" in result) ||
    !Array.isArray(result.rows)
  ) {
    throw new Error("Database returned an invalid migration baseline result");
  }
  return result.rows as T[];
}

function columnType(column: ActualColumn): string {
  if (column.data_type === "ARRAY" && column.udt_name.startsWith("_")) {
    return `${column.udt_name.slice(1)}[]`;
  }
  return column.data_type === "USER-DEFINED" ? column.udt_name : column.data_type;
}

function matchesSnapshot(
  actualColumns: ActualColumn[],
  snapshot: SchemaSnapshot,
): boolean {
  const actualByTable = new Map<string, ActualColumn[]>();
  for (const column of actualColumns) {
    const tableColumns = actualByTable.get(column.table_name) ?? [];
    tableColumns.push(column);
    actualByTable.set(column.table_name, tableColumns);
  }

  const expectedTables = Object.values(snapshot.tables);
  return expectedTables.every((table) => {
    const actual = actualByTable.get(table.name);
    const expectedColumns = Object.values(table.columns);
    if (!actual || actual.length !== expectedColumns.length) return false;
    const actualByName = new Map(actual.map((column) => [column.column_name, column]));
    return expectedColumns.every((column) => {
      const actualColumn = actualByName.get(column.name);
      return (
        actualColumn !== undefined &&
        columnType(actualColumn) === column.type &&
        (actualColumn.is_nullable === "NO") === column.notNull
      );
    });
  });
}

export async function baselineExistingSchema(
  db: TwiggyDb,
): Promise<number> {
  const ledgerRows = await queryRows<{ ledger_exists: boolean }>(
    db,
    sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS ledger_exists`,
  );
  if (ledgerRows[0]?.ledger_exists) {
    const appliedRows = await queryRows<{ count: number | string }>(
      db,
      sql`SELECT count(*)::integer AS count FROM drizzle.__drizzle_migrations`,
    );
    if (Number(appliedRows[0]?.count ?? 0) > 0) return 0;
  }

  const actualColumns = await queryRows<ActualColumn>(
    db,
    sql`
      SELECT table_name, column_name, udt_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
    `,
  );
  if (actualColumns.length === 0) return 0;

  const containsTwiggyTables = snapshots.some(({ snapshot }) =>
    Object.values(snapshot.tables).some((table) =>
      actualColumns.some((column) => column.table_name === table.name),
    ),
  );
  if (!containsTwiggyTables) return 0;

  const match = snapshots.find(({ snapshot }) =>
    matchesSnapshot(actualColumns, snapshot),
  );
  if (!match) {
    throw new Error(
      "Existing database does not match a known migration snapshot; no baseline was recorded. Inspect the schema before migrating.",
    );
  }

  const migrationFolder = path.resolve(process.cwd(), "drizzle");
  const hashes = await Promise.all(
    migrationJournal.entries.slice(0, match.migrationCount).map(async (entry) => {
      const contents = await readFile(
        path.join(migrationFolder, `${entry.tag}.sql`),
        "utf8",
      );
      return {
        hash: createHash("sha256").update(contents).digest("hex"),
        when: entry.when,
      };
    }),
  );

  await db.transaction(async (tx) => {
    await tx.execute(sql`CREATE SCHEMA IF NOT EXISTS drizzle`);
    await tx.execute(sql`
      CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);
    for (const migration of hashes) {
      await tx.execute(sql`
        INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES (${migration.hash}, ${migration.when})
      `);
    }
  });

  return match.migrationCount;
}
