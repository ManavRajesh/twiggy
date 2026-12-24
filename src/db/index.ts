import { Pool, neonConfig } from "@neondatabase/serverless";
import { drizzle, type NeonDatabase } from "drizzle-orm/neon-serverless";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import ws from "ws";
import * as schema from "./schema";

neonConfig.webSocketConstructor = ws;

export type TwiggyDb = PgDatabase<PgQueryResultHKT, typeof schema>;

let cachedPool: Pool | null = null;
let cachedDb: NeonDatabase<typeof schema> | null = null;

export function getDb(): TwiggyDb {
  if (cachedDb) {
    return cachedDb;
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured");
  }
  cachedPool = new Pool({ connectionString });
  cachedDb = drizzle(cachedPool, { schema });
  return cachedDb;
}

export function getNeonDb(): NeonDatabase<typeof schema> {
  getDb();
  if (!cachedDb) {
    throw new Error("Database pool was not initialized");
  }
  return cachedDb;
}

export async function closeDb(): Promise<void> {
  if (cachedPool) {
    await cachedPool.end();
    cachedPool = null;
    cachedDb = null;
  }
}

export { schema };
