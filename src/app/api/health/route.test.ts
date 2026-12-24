import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCatalog } from "@/db/seed";
import {
  createTestDb,
  type TestDbContext,
} from "../../../../tests/helpers/pglite-db";
import { GET } from "./route";

let ctx: TestDbContext;

vi.mock("@/db", async () => {
  const actual = await vi.importActual<typeof import("@/db")>("@/db");
  return {
    ...actual,
    getDb: () => ctx.db,
  };
});

describe("health endpoint", () => {
  beforeAll(async () => {
    ctx = await createTestDb();
    await seedCatalog(ctx.db);
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  it("reports database, catalog, configured providers, and commit without keys", async () => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "test-commit");
    vi.stubEnv("LLM_PROVIDER", "google");
    vi.stubEnv("GEMINI_API_KEY", "not-a-real-key");
    vi.stubEnv("GROQ_API_KEY", "");

    try {
      const response = await GET();
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({
        status: "ok",
        build: { commitSha: "test-commit" },
        db: "reachable",
        schema: { migrationsApplied: 4, upToDate: true },
        catalog: { restaurants: 120, dishes: 3000 },
        llm: { configuredProviders: ["google"] },
      });
      expect(JSON.stringify(body)).not.toContain("not-a-real-key");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
