import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildSessionCookieHeader,
  createApiToken,
  signupUser,
} from "@/core/auth/service";
import { mapToolError } from "@/core/tools";
import { seedCatalog } from "@/db/seed";
import {
  createTestDb,
  type TestDbContext,
} from "../../../../tests/helpers/pglite-db";
import { DELETE, GET, OPTIONS, POST } from "./route";

let ctx: TestDbContext;

vi.mock("@/db", async () => {
  const actual = await vi.importActual<typeof import("@/db")>("@/db");
  return {
    ...actual,
    getDb: () => ctx.db,
  };
});

async function callToolJson<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; structuredContent: T }> {
  const result = await client.callTool({ name, arguments: args });
  return result as unknown as { isError?: boolean; structuredContent: T };
}

async function connectMcpClient(token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(
    new URL("http://localhost/mcp"),
    {
      fetch: async (input, init) => {
        const req = new Request(input, init);
        return POST(req);
      },
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  );
  const client = new Client({ name: "twiggy-test-client", version: "0.1.0" });
  await client.connect(transport);
  return client;
}

describe("stateless MCP server (/mcp)", () => {
  let aliceToken: string;
  let aliceSessionCookie: string;
  let bobToken: string;

  beforeAll(async () => {
    ctx = await createTestDb();
    await seedCatalog(ctx.db);

    const alice = await signupUser(ctx.db, {
      email: "mcp-alice@example.com",
      password: "password-alice-123",
      name: "Alice MCP",
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
      default_budget: 2000,
    });
    aliceToken = await createApiToken(ctx.db, alice.user.id);
    aliceSessionCookie = buildSessionCookieHeader(alice.sessionToken).split(
      ";",
    )[0]!;

    const bob = await signupUser(ctx.db, {
      email: "mcp-bob@example.com",
      password: "password-bob-123",
      name: "Bob MCP",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
      default_budget: 2000,
    });
    bobToken = await createApiToken(ctx.db, bob.user.id);
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  it("returns 405 for GET and DELETE, and 401 bearer-only for missing/invalid/cookie-only auth", async () => {
    const getRes = await GET();
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("Allow")).toBe("POST");

    const delRes = await DELETE();
    expect(delRes.status).toBe(405);

    const preflight = await OPTIONS();
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain(
      "OPTIONS",
    );
    for (const header of ["Authorization", "Content-Type", "Accept", "mcp-session-id"]) {
      expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
        header,
      );
    }

    // No auth header
    const noAuth = await POST(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect(noAuth.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const noAuthJson = await noAuth.json();
    expect(noAuthJson.jsonrpc).toBe("2.0");
    expect(noAuthJson.error.code).toBe(-32001);

    // Session cookie ONLY must be rejected on /mcp (bearer only)
    const cookieOnly = await POST(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: aliceSessionCookie,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(cookieOnly.status).toBe(401);

    // Invalid bearer token
    const badBearer = await POST(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer bogus-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(badBearer.status).toBe(401);
  });

  it("lists all 10 tools with inputSchema, outputSchema, annotations, and no user_id/address args", async () => {
    const client = await connectMcpClient(aliceToken);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "add_to_cart",
        "cancel_order",
        "clear_cart",
        "get_menu",
        "place_order",
        "preview_order",
        "search_restaurants",
        "track_order",
        "update_cart_item",
        "view_cart",
      ]);

      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const tool of tools) {
        expect(tool.inputSchema).toBeDefined();
        expect(tool.outputSchema).toBeDefined();
        const props = Object.keys(
          (tool.inputSchema as { properties?: Record<string, unknown> })
            .properties ?? {},
        );
        expect(props).not.toContain("user_id");
        expect(props).not.toContain("userId");
        expect(props).not.toContain("address");
        expect(props).not.toContain("delivery_address");
      }

      for (const readOnly of [
        "search_restaurants",
        "get_menu",
        "view_cart",
        "track_order",
      ]) {
        expect(byName.get(readOnly)?.annotations?.readOnlyHint).toBe(true);
      }
      for (const destructive of ["place_order", "cancel_order", "clear_cart"]) {
        expect(byName.get(destructive)?.annotations?.destructiveHint).toBe(true);
      }

      const searchProperties = (
        byName.get("search_restaurants")?.inputSchema as {
          properties?: Record<string, Record<string, unknown>>;
        }
      ).properties;
      expect(searchProperties?.query).toMatchObject({
        type: "string",
        minLength: 1,
      });
      expect(searchProperties?.spiceMin).toMatchObject({
        type: "integer",
        minimum: 0,
        maximum: 5,
      });
      expect(searchProperties?.spiceMin).not.toHaveProperty("nullable", true);

      const menuProperties = (
        byName.get("get_menu")?.inputSchema as {
          properties?: Record<string, Record<string, unknown>>;
        }
      ).properties;
      expect(menuProperties?.query).toMatchObject({
        type: "string",
        minLength: 1,
      });
      expect(menuProperties?.spiceMin).toMatchObject({
        type: "integer",
        minimum: 0,
        maximum: 5,
      });
    } finally {
      await client.close();
    }
  });

  it("executes full flow, enforces confirmation guards, and isolates users through MCP", async () => {
    const alice = await connectMcpClient(aliceToken);
    const bob = await connectMcpClient(bobToken);

    try {
      // search -> get_menu -> add_to_cart -> view_cart -> preview_order
      const searchRes = await callToolJson<{
        restaurants: Array<{
          id: string;
          matching_dishes: Array<{ id: string }>;
        }>;
      }>(alice, "search_restaurants", { limit: 5 });
      expect(searchRes.isError).toBeFalsy();
      const restaurantId = searchRes.structuredContent.restaurants[0]!.id;
      expect("description" in searchRes.structuredContent.restaurants[0]!).toBe(
        false,
      );

      const menuRes = await callToolJson<{
        dishes: Array<{ id: string }>;
        restaurant: { description: { text: string; flagged: boolean } };
      }>(alice, "get_menu", { restaurant_id: restaurantId });
      expect(menuRes.isError).toBeFalsy();
      expect(menuRes.structuredContent.restaurant.description).toHaveProperty(
        "flagged",
      );
      const dishId = menuRes.structuredContent.dishes[0]!.id;

      const addRes = await callToolJson<{ subtotal: number }>(
        alice,
        "add_to_cart",
        { dish_id: dishId, qty: 1 },
      );
      expect(addRes.isError).toBeFalsy();
      expect(addRes.structuredContent.subtotal).toBeGreaterThan(0);

      // Cart isolation: Bob's cart is empty despite Alice adding an item,
      // and Bob calling update_cart_item / clear_cart cannot touch Alice's cart
      const bobCart = await callToolJson<{ items: unknown[] }>(
        bob,
        "view_cart",
        {},
      );
      expect(bobCart.isError).toBeFalsy();
      expect(bobCart.structuredContent.items).toHaveLength(0);

      const bobUpdateAttempt = await callToolJson<{ error: { code: string } }>(
        bob,
        "update_cart_item",
        { dish_id: dishId, quantity: 0 },
      );
      expect(bobUpdateAttempt.isError).toBe(true);
      expect(bobUpdateAttempt.structuredContent.error.code).toBe(
        "CART_ITEM_NOT_FOUND",
      );

      const bobClear = await callToolJson<{ items: unknown[] }>(
        bob,
        "clear_cart",
        {},
      );
      expect(bobClear.isError).toBeFalsy();

      const aliceCart = await callToolJson<{ items: unknown[] }>(
        alice,
        "view_cart",
        {},
      );
      expect(aliceCart.isError).toBeFalsy();
      expect(aliceCart.structuredContent.items).toHaveLength(1);

      // place_order without preview fails
      const noPreview = await callToolJson<{ error: { code: string } }>(
        alice,
        "place_order",
        { confirmation_id: "CFM_MISSING" },
      );
      expect(noPreview.isError).toBe(true);
      expect(noPreview.structuredContent.error.code).toBe(
        "CONFIRMATION_NOT_FOUND",
      );

      // preview_order returns exact confirmation fields
      const preview = await callToolJson<{
        confirmation_id: string;
        expires_at: string;
        items: unknown[];
        total: number;
        eta_minutes: number;
        requires_extra_confirmation: boolean;
        reasons: string[];
      }>(alice, "preview_order", {});
      expect(preview.isError).toBeFalsy();
      expect(Object.keys(preview.structuredContent).sort()).toEqual([
        "confirmation_id",
        "eta_minutes",
        "expires_at",
        "items",
        "max_total",
        "reasons",
        "requires_extra_confirmation",
        "total",
      ]);

      // Bob cannot place Alice's confirmation
      const crossUser = await callToolJson<{ error: { code: string } }>(
        bob,
        "place_order",
        { confirmation_id: preview.structuredContent.confirmation_id },
      );
      expect(crossUser.isError).toBe(true);
      expect(crossUser.structuredContent.error.code).toBe(
        "CONFIRMATION_FORBIDDEN",
      );

      // Alice places order -> tracks -> cancels
      const placed = await callToolJson<{ id: string; status: string }>(
        alice,
        "place_order",
        { confirmation_id: preview.structuredContent.confirmation_id },
      );
      expect(placed.isError).toBeFalsy();
      expect(placed.structuredContent.status).toBe("PLACED");

      const tracked = await callToolJson<{ id: string; status: string }>(
        alice,
        "track_order",
        { order_id: placed.structuredContent.id },
      );
      expect(tracked.isError).toBeFalsy();
      expect(tracked.structuredContent.id).toBe(placed.structuredContent.id);

      const cancelled = await callToolJson<{ status: string }>(
        alice,
        "cancel_order",
        { order_id: placed.structuredContent.id },
      );
      expect(cancelled.isError).toBeFalsy();
      expect(cancelled.structuredContent.status).toBe("CANCELLED");

      // Unknown error maps to generic INTERNAL_ERROR without stack trace
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const mapped = mapToolError(new Error("sensitive db stack secret"));
        expect(mapped.isError).toBe(true);
        expect(mapped.structuredContent).toEqual({
          error: { code: "INTERNAL_ERROR", message: "Internal server error" },
        });
        expect(JSON.stringify(mapped)).not.toContain("sensitive db stack");
      } finally {
        errSpy.mockRestore();
      }
    } finally {
      await alice.close();
      await bob.close();
    }
  });
});
