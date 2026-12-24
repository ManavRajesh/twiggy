import { count } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb, schema } from "@/db";
import { getSchemaMigrationStatus } from "@/db/migration-status";

export const dynamic = "force-dynamic";

function configuredLlmProviders(): string[] {
  const available: Record<string, boolean> = {
    google: Boolean(
      process.env.GEMINI_API_KEY?.trim() ||
        process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim(),
    ),
    groq: Boolean(process.env.GROQ_API_KEY?.trim()),
  };
  const configured = new Set<string>();
  const selected = process.env.LLM_PROVIDER?.trim().toLowerCase();
  const selectedProvider =
    selected === "gemini" ? "google" : selected || (available.google ? "google" : "groq");

  if (available[selectedProvider]) configured.add(selectedProvider);

  const fallback = process.env.LLM_FALLBACK_PROVIDER?.trim().toLowerCase();
  const fallbackProvider = fallback === "gemini" ? "google" : fallback;
  if (fallbackProvider && available[fallbackProvider]) {
    configured.add(fallbackProvider);
  }

  return [...configured];
}

export async function GET(): Promise<NextResponse> {
  const llm = { configuredProviders: configuredLlmProviders() };
  const build = { commitSha: process.env.VERCEL_GIT_COMMIT_SHA || null };

  try {
    const db = getDb();
    const [restaurantCount, dishCount] = await Promise.all([
      db.select({ count: count() }).from(schema.restaurants),
      db.select({ count: count() }).from(schema.dishes),
    ]);
    let migrationStatus = {
      migrationsApplied: 0,
      upToDate: false,
    };
    try {
      migrationStatus = await getSchemaMigrationStatus(db);
    } catch {
      // The database can be reachable while its migration ledger is missing.
    }
    const healthy = migrationStatus.upToDate;

    return NextResponse.json({
      status: healthy ? "ok" : "degraded",
      build,
      db: "reachable",
      schema: migrationStatus,
      catalog: {
        restaurants: Number(restaurantCount[0]?.count ?? 0),
        dishes: Number(dishCount[0]?.count ?? 0),
      },
      llm,
    }, { status: healthy ? 200 : 503 });
  } catch {
    return NextResponse.json(
      {
        status: "degraded",
        build,
        db: "unreachable",
        schema: { migrationsApplied: 0, upToDate: false },
        catalog: { restaurants: null, dishes: null },
        llm,
      },
      { status: 503 },
    );
  }
}
