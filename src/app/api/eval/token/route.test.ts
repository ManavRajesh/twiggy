import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getUserFromBearerOrSession } from "@/core/auth/service";
import {
  checkEvalTokenRateLimit,
  resetEvalTokenRateLimits,
} from "@/core/eval/token";
import {
  createTestDb,
  type TestDbContext,
} from "../../../../../tests/helpers/pglite-db";
import { OPTIONS, POST } from "./route";

let ctx: TestDbContext;

vi.mock("@/db", async () => {
  const actual = await vi.importActual<typeof import("@/db")>("@/db");
  return {
    ...actual,
    getDb: () => ctx.db,
  };
});

describe("eval token endpoint", () => {
  beforeAll(async () => {
    ctx = await createTestDb();
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(() => {
    resetEvalTokenRateLimits();
  });

  it("issues a bearer usable without a session and applies CORS", async () => {
    const response = await POST(
      new Request("http://localhost/api/eval/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-real-ip": "198.51.100.10",
        },
        body: JSON.stringify({
          diet: "veg",
          allergens: ["peanut"],
          city: "Bengaluru",
          budget: 400,
        }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(Object.keys(body)).toEqual(["token"]);
    expect(
      await getUserFromBearerOrSession(
        new Request("http://localhost/mcp", {
          headers: { Authorization: `Bearer ${body.token}` },
        }),
        ctx.db,
        { bearerOnly: true },
      ),
    ).toMatchObject({ authType: "bearer" });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it.each([
    { diet: "omnivore", allergens: [], city: "Bengaluru" },
    { diet: "veg", allergens: ["unknown"], city: "Bengaluru" },
    { diet: "veg", allergens: [], city: "Atlantis" },
  ])("returns 400 for invalid input: %o", async (input) => {
    const response = await POST(
      new Request("http://localhost/api/eval/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }),
    );

    expect(response.status).toBe(400);
  });

  it("allows preflight with the MCP bearer headers", async () => {
    const response = await OPTIONS();
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe(
      "POST, OPTIONS",
    );
    expect(response.headers.get("Access-Control-Allow-Headers")).toContain(
      "Authorization",
    );
    expect(response.headers.get("Access-Control-Allow-Headers")).toContain(
      "mcp-session-id",
    );
  });

  it("limits each IP to 60 requests per rolling hour", () => {
    const now = 1_000_000;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      expect(checkEvalTokenRateLimit("198.51.100.11", now)).toBe(true);
    }
    expect(checkEvalTokenRateLimit("198.51.100.11", now)).toBe(false);
    expect(
      checkEvalTokenRateLimit(
        "198.51.100.11",
        now + 60 * 60 * 1000,
      ),
    ).toBe(true);
  });
});
