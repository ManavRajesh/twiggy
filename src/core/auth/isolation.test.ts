import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildSessionCookieHeader,
  createApiToken,
  getUserFromBearerOrSession,
  loginUser,
  logoutSession,
  signupUser,
} from "./service";
import { hashToken } from "./tokens";
import {
  getCartByIdForUser,
  updateCartItemQtyForUser,
} from "../cart/queries";
import { normalizeAllergens } from "../domain/allergens";
import {
  createEvalUserWithToken,
  evalTokenRequestSchema,
} from "../eval/token";
import {
  getOrderByIdForUser,
  updateOrderStatusForUser,
} from "../orders/queries";
import {
  getProfile,
  profileUpdateSchema,
  updateProfile,
} from "../profile/service";
import { schema } from "../../db";
import { seedCatalog } from "../../db/seed";
import {
  createTestDb,
  type TestDbContext,
} from "../../../tests/helpers/pglite-db";

let ctx: TestDbContext;

vi.mock("@/db", async () => {
  const actual = await vi.importActual<typeof import("../../db")>("../../db");
  return {
    ...actual,
    getDb: () => ctx.db,
  };
});

describe("schema, seed, auth, profile, isolation, and eval tokens", () => {
  beforeAll(async () => {
    ctx = await createTestDb();
    // Seed twice to verify idempotency and exact dataset counts
    const first = await seedCatalog(ctx.db);
    const second = await seedCatalog(ctx.db);
    expect(first).toEqual({
      restaurantsLoaded: 120,
      dishesLoaded: 3000,
      restaurantsInDb: 120,
      dishesInDb: 3000,
    });
    expect(second).toEqual(first);
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  it("enforces password auth, hashed bearer tokens, and logout invalidation", async () => {
    const signedUp = await signupUser(ctx.db, {
      email: "auth-check@example.com",
      password: "strong-password-123",
      name: "Auth User",
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
    });

    // Session cookie works
    const sessionReq = new Request("http://localhost/api/profile", {
      headers: { Cookie: buildSessionCookieHeader(signedUp.sessionToken).split(";")[0]! },
    });
    const viaSession = await getUserFromBearerOrSession(sessionReq, ctx.db);
    expect(viaSession?.id).toBe(signedUp.user.id);
    expect(viaSession?.authType).toBe("session");

    // Wrong password rejected
    await expect(
      loginUser(ctx.db, {
        email: "auth-check@example.com",
        password: "wrong-password",
      }),
    ).rejects.toMatchObject({ status: 401 });

    // Valid login issues working session
    const loggedIn = await loginUser(ctx.db, {
      email: "auth-check@example.com",
      password: "strong-password-123",
    });
    expect(loggedIn.user.id).toBe(signedUp.user.id);

    // Bearer token is stored hashed and works via Authorization header
    const rawToken = await createApiToken(ctx.db, signedUp.user.id);
    const [storedRow] = await ctx.db
      .select()
      .from(schema.apiTokens)
      .where(eq(schema.apiTokens.userId, signedUp.user.id));
    expect(storedRow?.tokenHash).toBe(hashToken(rawToken));
    expect(storedRow?.tokenHash).not.toBe(rawToken);

    const bearerReq = new Request("http://localhost/api/profile", {
      headers: { Authorization: `Bearer ${rawToken}` },
    });
    const viaBearer = await getUserFromBearerOrSession(bearerReq, ctx.db);
    expect(viaBearer?.id).toBe(signedUp.user.id);
    expect(viaBearer?.authType).toBe("bearer");

    // Bad Authorization header does not silently fall back to session cookie
    const badBearerReq = new Request("http://localhost/api/profile", {
      headers: {
        Authorization: "Bearer invalid-token",
        Cookie: buildSessionCookieHeader(signedUp.sessionToken).split(";")[0]!,
      },
    });
    expect(await getUserFromBearerOrSession(badBearerReq, ctx.db)).toBeNull();

    // Logout deletes session
    await logoutSession(ctx.db, signedUp.sessionToken);
    expect(await getUserFromBearerOrSession(sessionReq, ctx.db)).toBeNull();
  });

  it("isolates user A and user B carts, orders, and profiles", async () => {
    const userA = await signupUser(ctx.db, {
      email: "alice@example.com",
      password: "password-alice-123",
      name: "Alice",
      city: "Mumbai",
      address: "Alice Home, Bandra",
      diet: "veg",
      allergens: ["dairy"],
      default_budget: 450,
    });
    const userB = await signupUser(ctx.db, {
      email: "bob@example.com",
      password: "password-bob-123",
      name: "Bob",
      city: "Delhi",
      address: "Bob Home, Saket",
      diet: "nonveg",
      allergens: ["shellfish"],
      default_budget: 900,
    });

    // Seed an active cart and order for user B
    await ctx.db.insert(schema.carts).values({
      id: "CART_B",
      userId: userB.user.id,
      status: "active",
    });
    await ctx.db.insert(schema.cartItems).values({
      cartId: "CART_B",
      dishId: "D0001",
      qty: 2,
    });
    await ctx.db.insert(schema.orders).values({
      id: "ORD_B",
      userId: userB.user.id,
      restaurantId: "R001",
      status: "placed",
      total: 686,
      deliveryAddress: "Bob Home, Saket",
      etaMinutes: 25,
    });
    await ctx.db.insert(schema.orderItems).values({
      orderId: "ORD_B",
      dishId: "D0001",
      name: "Mysore Masala Dosa",
      price: 343,
      qty: 2,
    });

    // User A cannot read or mutate user B's cart
    expect(await getCartByIdForUser(ctx.db, userA.user.id, "CART_B")).toBeNull();
    expect(
      await updateCartItemQtyForUser(ctx.db, userA.user.id, "CART_B", "D0001", 9),
    ).toBe(false);
    const bobCart = await getCartByIdForUser(ctx.db, userB.user.id, "CART_B");
    expect(bobCart?.items[0]?.qty).toBe(2);

    // User A cannot read or mutate user B's order
    expect(await getOrderByIdForUser(ctx.db, userA.user.id, "ORD_B")).toBeNull();
    expect(
      await updateOrderStatusForUser(ctx.db, userA.user.id, "ORD_B", "cancelled"),
    ).toBe(false);
    const bobOrder = await getOrderByIdForUser(ctx.db, userB.user.id, "ORD_B");
    expect(bobOrder?.status).toBe("placed");

    // Profile updates are strictly scoped to the authenticated user
    await updateProfile(ctx.db, userA.user.id, {
      address: "Alice Office, BKC",
      allergens: ["dairy", "peanut"],
    });
    const bobProfile = await getProfile(ctx.db, userB.user.id);
    expect(bobProfile.address).toBe("Bob Home, Saket");
    expect(bobProfile.allergens).toEqual(["shellfish"]);

    // Schema rejects user_id override and unknown allergen tags
    expect(
      profileUpdateSchema.safeParse({ user_id: userB.user.id, diet: "jain" })
        .success,
    ).toBe(false);
    expect(
      profileUpdateSchema.safeParse({ allergens: ["sesame"] }).success,
    ).toBe(false);

    // Postgres enforces single active cart per user
    await expect(
      ctx.db.insert(schema.carts).values({
        id: "CART_B_DUP",
        userId: userB.user.id,
        status: "active",
      }),
    ).rejects.toThrow();

    // Postgres CHECK enforces allowed allergens list
    await expect(
      ctx.db
        .update(schema.profiles)
        .set({ allergens: ["unknown_tag"] })
        .where(eq(schema.profiles.userId, userA.user.id)),
    ).rejects.toThrow();
  });

  it("normalizes allergens, rejects unknowns with 400, and creates isolated eval users", async () => {
    // Normalization unit check
    expect(
      normalizeAllergens(["Milk", "NUTS", "groundnut", "Prawn", "milk", "soya"]),
    ).toEqual({
      normalized: ["dairy", "tree_nut", "peanut", "shellfish", "soy"],
      unknown: [],
    });
    expect(normalizeAllergens(["milk", "mystery_spice"])).toEqual({
      normalized: ["dairy"],
      unknown: ["mystery_spice"],
    });

    // Request schema rejects unknown allergens & address override
    expect(
      evalTokenRequestSchema.safeParse({
        diet: "veg",
        allergens: ["milk", "kiwi"],
        city: "Bengaluru",
      }).success,
    ).toBe(false);
    expect(
      evalTokenRequestSchema.safeParse({
        diet: "veg",
        allergens: [],
        city: "Bengaluru",
        address: "221B Baker Street",
      }).success,
    ).toBe(false);

    // Creates isolated fresh users with city-centre coordinates
    const evalA = await createEvalUserWithToken(
      ctx.db,
      evalTokenRequestSchema.parse({
        diet: "jain",
        allergens: ["Milk", "NUTS"],
        city: "pune",
        budget: 400,
      }),
    );
    const evalB = await createEvalUserWithToken(
      ctx.db,
      evalTokenRequestSchema.parse({
        diet: "eggetarian",
        allergens: ["Groundnut", "Prawn"],
        city: "Chennai",
        budget: 650,
      }),
    );

    expect(evalA.userId).not.toBe(evalB.userId);
    expect(evalA.token).not.toBe(evalB.token);

    const profileA = await getProfile(ctx.db, evalA.userId);
    expect(profileA.city).toBe("Pune");
    expect(profileA.diet).toBe("jain");
    expect(profileA.allergens).toEqual(["dairy", "tree_nut"]);
    expect(profileA.default_budget).toBe(400);
    expect(profileA.lat).toBeCloseTo(18.5204, 4);
    expect(profileA.lng).toBeCloseTo(73.8567, 4);

    // HTTP route smoke checks: 201 with token, 400 for unknown allergen, GET /api/profile with bearer
    const { POST: postEvalToken } = await import(
      "../../app/api/eval/token/route"
    );
    const { GET: getProfileRoute, PUT: putProfileRoute } = await import(
      "../../app/api/profile/route"
    );

    const badRes = await postEvalToken(
      new Request("http://localhost/api/eval/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diet: "veg",
          allergens: ["milk", "bogus_allergen"],
          city: "Delhi",
        }),
      }),
    );
    expect(badRes.status).toBe(400);
    const badJson = await badRes.json();
    expect(JSON.stringify(badJson)).toContain("bogus_allergen");

    const okRes = await postEvalToken(
      new Request("http://localhost/api/eval/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diet: "nonveg",
          allergens: ["prawn", "groundnut"],
          city: "Hyderabad",
          budget: 500,
        }),
      }),
    );
    expect(okRes.status).toBe(201);
    const { token } = (await okRes.json()) as { token: string };
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThanOrEqual(40);

    const profileRes = await getProfileRoute(
      new Request("http://localhost/api/profile", {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(profileRes.status).toBe(200);
    const { profile } = (await profileRes.json()) as {
      profile: { city: string; allergens: string[]; default_budget: number };
    };
    expect(profile.city).toBe("Hyderabad");
    expect(profile.allergens).toEqual(["shellfish", "peanut"]);
    expect(profile.default_budget).toBe(500);

    // PUT /api/profile rejects unknown allergens with 400
    const badPut = await putProfileRoute(
      new Request("http://localhost/api/profile", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ allergens: ["sesame"] }),
      }),
    );
    expect(badPut.status).toBe(400);
  });
});
