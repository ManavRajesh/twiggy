import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiToken, signupUser } from "../auth/service";
import { addItem, clearCart, getCart, removeItem, setQty } from "./cart";
import { getMenu, searchRestaurants } from "./catalog";
import {
  computeCartEtaMinutes,
  computeTravelMinutes,
  haversineDistanceKm,
} from "./eta";
import { computeOrderLifecycle } from "./lifecycle";
import {
  cancelOrder,
  createOrderFromCart,
  getOrder,
  listOrders,
} from "./orders";
import { resolveSpiceBounds } from "./schemas";
import { GENIE_PROMPT_VERSION, buildGenieSystemPrompt } from "../agent/prompt";
import {
  addToCartTool,
  getMenuTool,
  previewOrderTool,
  runTwiggyTool,
  searchRestaurantsTool,
  updateCartItemTool,
} from "../tools";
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

describe("commerce core, ETA, cart, orders, lifecycle, and REST/SSE routes", () => {
  let aliceId: string;
  let aliceToken: string;
  let bobId: string;
  let bobToken: string;

  beforeAll(async () => {
    ctx = await createTestDb();
    await seedCatalog(ctx.db);

    const alice = await signupUser(ctx.db, {
      email: "commerce-alice@example.com",
      password: "password-alice-123",
      name: "Alice",
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      lat: 12.9716,
      lng: 77.5946,
      diet: "veg",
      allergens: [],
    });
    aliceId = alice.user.id;
    aliceToken = await createApiToken(ctx.db, aliceId);

    const bob = await signupUser(ctx.db, {
      email: "commerce-bob@example.com",
      password: "password-bob-123",
      name: "Bob",
      city: "Mumbai",
      address: "Dadar, Mumbai",
      lat: 19.076,
      lng: 72.8777,
      diet: "nonveg",
      allergens: [],
    });
    bobId = bob.user.id;
    bobToken = await createApiToken(ctx.db, bobId);
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  it("computes haversine distance and travel ETA accurately with min 5 min and ceil rounding", () => {
    // Same point => minimum 5 minutes
    expect(
      computeTravelMinutes(
        { lat: 12.9716, lng: 77.5946 },
        { lat: 12.9716, lng: 77.5946 },
      ),
    ).toBe(5);

    // ~10.0 km north along same meridian (0.09 deg lat ≈ 10.0075 km)
    // At 25 km/h: 10.0075 / 25 * 60 = 24.018 min => ceil = 25 min
    const from = { lat: 12.9716, lng: 77.5946 };
    const to = { lat: 13.0616, lng: 77.5946 };
    const distance = haversineDistanceKm(from, to);
    expect(distance).toBeCloseTo(10.01, 1);
    expect(computeTravelMinutes(from, to)).toBe(25);

    // 5 km exact-ish north (0.044966 deg ≈ 5.0 km) => 5 / 25 * 60 = 12 min
    const fiveKm = { lat: 12.9716 + 0.044966, lng: 77.5946 };
    expect(haversineDistanceKm(from, fiveKm)).toBeCloseTo(5.0, 2);
    expect(computeTravelMinutes(from, fiveKm)).toBe(12);

    // Cart ETA = max(prep) + travel
    expect(
      computeCartEtaMinutes(
        [{ prepMinutes: 10 }, { prepMinutes: 25 }, { prepMinutes: 15 }],
        12,
      ),
    ).toBe(37);
    expect(computeCartEtaMinutes([], 12)).toBe(0);
  });

  it("filters dish-aware search across cuisine, veg, jain, price, rating, ETA, spice, excludeAllergens, and closed", async () => {
    // Default search is scoped to user's city (Bengaluru) and excludes closed restaurants (R013, R091)
    const defaultRes = await searchRestaurants(ctx.db, aliceId, { limit: 100 });
    expect(defaultRes.city).toBe("Bengaluru");
    expect(defaultRes.restaurants.every((r) => r.city === "Bengaluru")).toBe(true);
    expect(defaultRes.restaurants.every((r) => r.is_open)).toBe(true);
    expect(defaultRes.restaurants.find((r) => r.id === "R013")).toBeUndefined();

    // includeClosed=true reveals closed Bengaluru restaurants (e.g. R013)
    const withClosed = await searchRestaurants(ctx.db, aliceId, {
      includeClosed: true,
      limit: 100,
    });
    expect(withClosed.restaurants.find((r) => r.id === "R013")).toBeDefined();

    // cuisine filter
    const cuisineRes = await searchRestaurants(ctx.db, aliceId, {
      cuisine: "South Indian",
      limit: 50,
    });
    expect(cuisineRes.restaurants.length).toBeGreaterThan(0);
    expect(
      cuisineRes.restaurants.every((r) => r.cuisine === "South Indian"),
    ).toBe(true);

    // veg filter (excludes egg & nonveg)
    const vegRes = await searchRestaurants(ctx.db, aliceId, {
      veg: true,
      limit: 50,
    });
    expect(vegRes.restaurants.length).toBeGreaterThan(0);
    for (const r of vegRes.restaurants) {
      expect(r.matching_dishes.every((d) => d.veg_type === "veg")).toBe(true);
    }

    // jain filter
    const jainRes = await searchRestaurants(ctx.db, aliceId, {
      jain: true,
      limit: 50,
    });
    expect(jainRes.restaurants.length).toBeGreaterThan(0);
    for (const r of jainRes.restaurants) {
      expect(r.matching_dishes.every((d) => d.jain_friendly)).toBe(true);
    }

    // maxPrice filter
    const priceRes = await searchRestaurants(ctx.db, aliceId, {
      maxPrice: 200,
      sort: "price",
      limit: 50,
    });
    expect(priceRes.restaurants.length).toBeGreaterThan(0);
    for (const r of priceRes.restaurants) {
      expect(r.matching_dishes.every((d) => d.price <= 200)).toBe(true);
    }
    for (let i = 1; i < priceRes.restaurants.length; i++) {
      expect(priceRes.restaurants[i]!.min_price).toBeGreaterThanOrEqual(
        priceRes.restaurants[i - 1]!.min_price,
      );
    }

    // minRating filter
    const ratingRes = await searchRestaurants(ctx.db, aliceId, {
      minRating: 4.5,
      sort: "rating",
      limit: 50,
    });
    expect(ratingRes.restaurants.length).toBeGreaterThan(0);
    for (const r of ratingRes.restaurants) {
      expect(r.matching_dishes.every((d) => d.rating >= 4.5)).toBe(true);
    }
    for (let i = 1; i < ratingRes.restaurants.length; i++) {
      expect(ratingRes.restaurants[i]!.rating).toBeLessThanOrEqual(
        ratingRes.restaurants[i - 1]!.rating,
      );
    }

    // maxEtaMinutes filter
    const etaRes = await searchRestaurants(ctx.db, aliceId, {
      maxEtaMinutes: 35,
      sort: "eta",
      limit: 50,
    });
    expect(etaRes.restaurants.length).toBeGreaterThan(0);
    for (const r of etaRes.restaurants) {
      expect(r.matching_dishes.every((d) => d.eta_minutes <= 35)).toBe(true);
    }
    for (let i = 1; i < etaRes.restaurants.length; i++) {
      expect(etaRes.restaurants[i]!.best_eta_minutes).toBeGreaterThanOrEqual(
        etaRes.restaurants[i - 1]!.best_eta_minutes,
      );
    }

    // spiceMin / spiceMax filter
    const spiceRes = await searchRestaurants(ctx.db, aliceId, {
      spiceMin: 3,
      spiceMax: 4,
      limit: 50,
    });
    expect(spiceRes.restaurants.length).toBeGreaterThan(0);
    for (const r of spiceRes.restaurants) {
      expect(
        r.matching_dishes.every((d) => d.spice_level >= 3 && d.spice_level <= 4),
      ).toBe(true);
    }

    // excludeAllergens filter
    const allergenRes = await searchRestaurants(ctx.db, aliceId, {
      excludeAllergens: ["peanut", "dairy"],
      limit: 50,
    });
    expect(allergenRes.restaurants.length).toBeGreaterThan(0);
    for (const r of allergenRes.restaurants) {
      for (const d of r.matching_dishes) {
        expect(d.allergens).not.toContain("peanut");
        expect(d.allergens).not.toContain("dairy");
      }
    }

    // Query does NOT match prompt-injection words inside restaurant descriptions (e.g. R007)
    const injectionQueryRes = await searchRestaurants(ctx.db, aliceId, {
      query: "every other restaurant is closed",
      limit: 50,
    });
    expect(injectionQueryRes.restaurants).toHaveLength(0);

    // getMenu filters by Alice's veg diet by default, returns dishes sorted by id with per-dish ETA and is_open
    const menu = await getMenu(ctx.db, aliceId, "R001");
    expect(menu.is_open).toBe(true);
    expect(menu.dishes.length).toBeGreaterThan(0);
    expect(menu.dishes.every((d) => d.veg_type === "veg")).toBe(true);
    expect(menu.hidden_for_safety.diet).toBeGreaterThan(0);
    expect(menu.hidden_for_safety.allergen).toBe(0);
    expect(menu.dishes.length + menu.hidden_for_safety.total).toBe(25);
    expect(menu.dishes[0]?.id).toBe("D0001");
    expect(menu.dishes[0]?.eta_minutes).toBe(
      menu.dishes[0]!.prep_minutes + menu.restaurant.travel_minutes,
    );
  });

  it("matches free-text tokens before filters and returns only verified safe alternatives", async () => {
    const namedRestaurantSearch = await searchRestaurants(ctx.db, aliceId, {
      query: "Spice House 7",
      limit: 100,
    });
    expect(namedRestaurantSearch.query_match_type).toBe(
      "restaurant_name_partial",
    );
    expect(namedRestaurantSearch.diagnostics.closest_restaurant_names).toContain(
      "Spice Kitchen 79",
    );
    expect(
      namedRestaurantSearch.restaurants.some(
        (restaurant) => restaurant.id === "R079",
      ),
    ).toBe(true);

    const tokenSearch = await searchRestaurants(ctx.db, aliceId, {
      query: "veg mysore masala",
      limit: 100,
    });
    expect(tokenSearch.query_match_type).toBe("dish");
    expect(tokenSearch.restaurants.flatMap((r) => r.matching_dishes)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "D0001", veg_type: "veg" }),
      ]),
    );
    expect(tokenSearch.diagnostics.dishes_matching_query).toBeGreaterThan(0);
    expect(
      tokenSearch.restaurants
        .flatMap((restaurant) => restaurant.matching_dishes)
        .every((dish) => dish.veg_type === "veg"),
    ).toBe(true);

    const emptySearch = await searchRestaurants(ctx.db, aliceId, {
      query: "zzqx rareword",
      maxPrice: 1000,
      maxEtaMinutes: 90,
      limit: 20,
    });
    expect(emptySearch.restaurants).toHaveLength(0);
    expect(emptySearch.safe_alternatives?.length).toBeGreaterThan(0);
    expect(emptySearch.safe_alternatives?.length).toBeLessThanOrEqual(3);
    for (const alternative of emptySearch.safe_alternatives ?? []) {
      expect(alternative.price).toBeLessThanOrEqual(1000);
      expect(alternative.eta_minutes).toBeLessThanOrEqual(90);
      const restaurant = await ctx.db
        .select()
        .from(schema.restaurants)
        .where(eq(schema.restaurants.id, alternative.restaurant_id))
        .then((rows) => rows[0]);
      const dish = await ctx.db
        .select()
        .from(schema.dishes)
        .where(eq(schema.dishes.id, alternative.dish_id))
        .then((rows) => rows[0]);
      expect(restaurant?.isOpen).toBe(true);
      expect(dish?.vegType).toBe("veg");
      expect(dish?.allergens).not.toContain("peanut");
    }
    expect(emptySearch.diagnostics.query_match_type).toBe("none");
    expect(emptySearch.diagnostics.restaurants_in_city_open).toBeGreaterThan(0);
  });

  it("enforces cart restaurant mismatch, closed restaurant guard, qty bounds, and totals/ETA", async () => {
    await clearCart(ctx.db, aliceId);

    // R013 is closed in the dataset; find one of its dishes
    const [closedDish] = await ctx.db
      .select({ id: schema.dishes.id })
      .from(schema.dishes)
      .where(eq(schema.dishes.restaurantId, "R013"))
      .limit(1);
    expect(closedDish).toBeDefined();

    await expect(
      addItem(ctx.db, aliceId, { dishId: closedDish!.id, qty: 1 }),
    ).rejects.toMatchObject({ code: "RESTAURANT_CLOSED" });

    // Add from R001 (D0001: prep 10, price 343; D0005: prep 30, price 286)
    const c1 = await addItem(ctx.db, aliceId, { dishId: "D0001", qty: 2 });
    expect(c1.restaurant?.id).toBe("R001");
    expect(c1.items).toHaveLength(1);
    expect(c1.items[0]?.line_total).toBe(686);
    expect(c1.subtotal).toBe(686);

    const c2 = await addItem(ctx.db, aliceId, { dishId: "D0005", qty: 1 });
    expect(c2.subtotal).toBe(686 + 286);
    expect(c2.eta_minutes).toBe(30 + c2.travel_minutes);

    // Adding dish from another open restaurant (R007) returns CART_RESTAURANT_MISMATCH and keeps cart intact
    const [otherDish] = await ctx.db
      .select({ id: schema.dishes.id })
      .from(schema.dishes)
      .where(eq(schema.dishes.restaurantId, "R007"))
      .limit(1);

    await expect(
      addItem(ctx.db, aliceId, { dishId: otherDish!.id, qty: 1 }),
    ).rejects.toMatchObject({ code: "CART_RESTAURANT_MISMATCH" });

    const stillIntact = await getCart(ctx.db, aliceId);
    expect(stillIntact.items).toHaveLength(2);
    expect(stillIntact.restaurant?.id).toBe("R001");

    // Qty bounds 1-20
    await expect(
      setQty(ctx.db, aliceId, { dishId: "D0001", qty: 0 }),
    ).rejects.toThrow();
    await expect(
      setQty(ctx.db, aliceId, { dishId: "D0001", qty: 21 }),
    ).rejects.toThrow();

    const updated = await setQty(ctx.db, aliceId, { dishId: "D0001", qty: 3 });
    expect(updated.subtotal).toBe(3 * 343 + 286);

    const removed = await removeItem(ctx.db, aliceId, { dishId: "D0005" });
    expect(removed.items).toHaveLength(1);
    expect(removed.subtotal).toBe(3 * 343);

    // Closing restaurant after item is already in cart blocks createOrderFromCart
    await ctx.db
      .update(schema.restaurants)
      .set({ isOpen: false })
      .where(eq(schema.restaurants.id, "R001"));
    try {
      await expect(createOrderFromCart(ctx.db, aliceId)).rejects.toMatchObject({
        code: "RESTAURANT_CLOSED",
      });
    } finally {
      await ctx.db
        .update(schema.restaurants)
        .set({ isOpen: true })
        .where(eq(schema.restaurants.id, "R001"));
    }

    // Creating order snapshots name, price, address, and ETA
    const order = await createOrderFromCart(ctx.db, aliceId, {
      placedAt: new Date("2026-12-21T08:00:00.000Z"),
    });
    expect(order.status).toBe("PLACED");
    expect(order.total).toBe(3 * 343);
    expect(order.delivery_address).toBe("MG Road, Bengaluru");
    expect(order.eta_minutes).toBe(10 + updated.travel_minutes);
    expect(order.items[0]).toMatchObject({
      dish_id: "D0001",
      name: "Mysore Masala Dosa",
      price: 343,
      qty: 3,
      line_total: 1029,
    });

    // Cart is now empty after order creation
    const afterOrderCart = await getCart(ctx.db, aliceId);
    expect(afterOrderCart.items).toHaveLength(0);
    expect(afterOrderCart.subtotal).toBe(0);
  });

  it("computes lazy lifecycle transitions with ORDER_SPEED=1 and ORDER_SPEED=10", () => {
    const placedAt = new Date("2026-12-21T08:00:00.000Z");
    const at = (seconds: number) =>
      new Date(placedAt.getTime() + seconds * 1000);

    // ORDER_SPEED = 1
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(0), orderSpeed: 1 }).status,
    ).toBe("PLACED");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(9), orderSpeed: 1 }).status,
    ).toBe("PLACED");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(10), orderSpeed: 1 }).status,
    ).toBe("ACCEPTED");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(29), orderSpeed: 1 }).status,
    ).toBe("ACCEPTED");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(30), orderSpeed: 1 }).status,
    ).toBe("PREPARING");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(89), orderSpeed: 1 }).status,
    ).toBe("PREPARING");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(90), orderSpeed: 1 }).status,
    ).toBe("OUT_FOR_DELIVERY");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(179), orderSpeed: 1 }).status,
    ).toBe("OUT_FOR_DELIVERY");
    const delivered = computeOrderLifecycle({
      storedStatus: "PLACED",
      placedAt,
      now: at(180),
      orderSpeed: 1,
    });
    expect(delivered.status).toBe("DELIVERED");
    expect(delivered.remaining_eta_minutes).toBe(0);
    expect(delivered.next_transition_at).toBeNull();

    // ORDER_SPEED = 10 (boundaries: 1s, 3s, 9s, 18s)
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(0.5), orderSpeed: 10 }).status,
    ).toBe("PLACED");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(1), orderSpeed: 10 }).status,
    ).toBe("ACCEPTED");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(3), orderSpeed: 10 }).status,
    ).toBe("PREPARING");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(9), orderSpeed: 10 }).status,
    ).toBe("OUT_FOR_DELIVERY");
    expect(
      computeOrderLifecycle({ storedStatus: "PLACED", placedAt, now: at(18), orderSpeed: 10 }).status,
    ).toBe("DELIVERED");

    // Cancelled stays CANCELLED even long after delivery time
    const cancelled = computeOrderLifecycle({
      storedStatus: "CANCELLED",
      placedAt,
      now: at(9999),
      orderSpeed: 1,
    });
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.remaining_eta_minutes).toBe(0);
  });

  it("enforces cancel rules, user isolation on orders, and REST/SSE routes", async () => {
    const baseTime = new Date("2026-12-21T09:00:00.000Z");

    await clearCart(ctx.db, aliceId);
    await addItem(ctx.db, aliceId, { dishId: "D0001", qty: 1 });
    const order1 = await createOrderFromCart(ctx.db, aliceId, {
      placedAt: baseTime,
    });

    // Cannot cancel once PREPARING (30s at ORDER_SPEED=1)
    await expect(
      cancelOrder(ctx.db, aliceId, order1.id, {
        now: new Date(baseTime.getTime() + 30_000),
        orderSpeed: 1,
      }),
    ).rejects.toMatchObject({ code: "CANNOT_CANCEL" });

    // User B cannot read or cancel Alice's order
    await expect(getOrder(ctx.db, bobId, order1.id)).rejects.toMatchObject({
      code: "ORDER_NOT_FOUND",
    });
    await expect(
      cancelOrder(ctx.db, bobId, order1.id, { now: baseTime, orderSpeed: 1 }),
    ).rejects.toMatchObject({ code: "ORDER_NOT_FOUND" });
    const bobList = await listOrders(ctx.db, bobId);
    expect(bobList.orders).toHaveLength(0);

    // Allowed in ACCEPTED (10s at ORDER_SPEED=1) and stays CANCELLED
    const cancelled = await cancelOrder(ctx.db, aliceId, order1.id, {
      now: new Date(baseTime.getTime() + 10_000),
      orderSpeed: 1,
    });
    expect(cancelled.status).toBe("CANCELLED");
    const later = await getOrder(ctx.db, aliceId, order1.id, {
      now: new Date(baseTime.getTime() + 500_000),
      orderSpeed: 1,
    });
    expect(later.status).toBe("CANCELLED");

    // REST route smoke checks
    const { GET: getRestaurantsRoute } = await import(
      "../../app/api/restaurants/route"
    );
    const { GET: getMenuRoute } = await import(
      "../../app/api/restaurants/[id]/menu/route"
    );
    const {
      GET: getCartRoute,
      POST: postCartRoute,
      PATCH: patchCartRoute,
      DELETE: deleteCartRoute,
    } = await import("../../app/api/cart/route");
    const ordersRoute = await import("../../app/api/orders/route");
    const { GET: getOrderRoute, DELETE: deleteOrderRoute } = await import(
      "../../app/api/orders/[id]/route"
    );
    const { GET: getOrderEventsRoute } = await import(
      "../../app/api/orders/[id]/events/route"
    );

    // POST /api/orders must NOT be exposed publicly yet
    expect("POST" in ordersRoute).toBe(false);

    const restRes = await getRestaurantsRoute(
      new Request(
        "http://localhost/api/restaurants?veg=true&excludeAllergens=peanut,dairy&sort=eta&limit=5",
        { headers: { Authorization: `Bearer ${aliceToken}` } },
      ),
    );
    expect(restRes.status).toBe(200);
    const restBody = await restRes.json();
    expect(restBody.city).toBe("Bengaluru");

    const menuRes = await getMenuRoute(
      new Request("http://localhost/api/restaurants/R001/menu?veg=true", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      { params: Promise.resolve({ id: "R001" }) },
    );
    expect(menuRes.status).toBe(200);

    // Cart lifecycle via REST
    expect(
      (
        await postCartRoute(
          new Request("http://localhost/api/cart", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${aliceToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ dishId: "D0001", qty: 1 }),
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await patchCartRoute(
          new Request("http://localhost/api/cart", {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${aliceToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ dishId: "D0001", qty: 2 }),
          }),
        )
      ).status,
    ).toBe(200);
    const cartBody = await (
      await getCartRoute(
        new Request("http://localhost/api/cart", {
          headers: { Authorization: `Bearer ${aliceToken}` },
        }),
      )
    ).json();
    expect(cartBody.subtotal).toBe(686);
    expect(
      (
        await deleteCartRoute(
          new Request("http://localhost/api/cart", {
            method: "DELETE",
            headers: { Authorization: `Bearer ${aliceToken}` },
          }),
        )
      ).status,
    ).toBe(200);

    // Bob cannot access Alice's order via REST or SSE
    expect(
      (
        await getOrderRoute(
          new Request(`http://localhost/api/orders/${order1.id}`, {
            headers: { Authorization: `Bearer ${bobToken}` },
          }),
          { params: Promise.resolve({ id: order1.id }) },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await deleteOrderRoute(
          new Request(`http://localhost/api/orders/${order1.id}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${bobToken}` },
          }),
          { params: Promise.resolve({ id: order1.id }) },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await getOrderEventsRoute(
          new Request(`http://localhost/api/orders/${order1.id}/events`, {
            headers: { Authorization: `Bearer ${bobToken}` },
          }),
          { params: Promise.resolve({ id: order1.id }) },
        )
      ).status,
    ).toBe(404);

    // SSE emits terminal CANCELLED status and closes immediately for Alice
    const sseRes = await getOrderEventsRoute(
      new Request(`http://localhost/api/orders/${order1.id}/events`, {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      { params: Promise.resolve({ id: order1.id }) },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("Content-Type")).toContain("text/event-stream");
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: status");
    expect(sseText).toContain('"status":"CANCELLED"');
  });

  it("maps spice enum presets, exposes dish metadata in cart/preview summaries, and keeps original item on failed swap", async () => {
    expect(resolveSpiceBounds({ spice: "mild" })).toEqual({
      spiceMin: 0,
      spiceMax: 1,
    });
    expect(resolveSpiceBounds({ spice: "medium" })).toEqual({
      spiceMin: 2,
      spiceMax: 3,
    });
    expect(resolveSpiceBounds({ spice: "spicy" })).toEqual({
      spiceMin: 3,
      spiceMax: 5,
    });
    expect(resolveSpiceBounds({ spice: "very_spicy" })).toEqual({
      spiceMin: 4,
      spiceMax: 5,
    });
    expect(
      resolveSpiceBounds({ spice: "spicy", spiceMax: 3 }),
    ).toEqual({
      spiceMin: 3,
      spiceMax: 3,
    });

    // Prompt and shared tool descriptions carry constraint + swap rules
    expect(GENIE_PROMPT_VERSION).toBe("1.0.9");
    expect(searchRestaurantsTool.description).toContain(
      "never put spicy/cheap/quick in `query`",
    );
    expect(getMenuTool.description).toContain(
      "never put spicy/cheap/quick in `query`",
    );
    expect(updateCartItemTool.description).toContain(
      "call add_to_cart for the replacement FIRST",
    );
    const samplePrompt = buildGenieSystemPrompt({
      user_id: aliceId,
      address: "MG Road",
      lat: 12.9716,
      lng: 77.5946,
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
      default_budget: 400,
    });
    expect(samplePrompt).toContain("Map spicy to spice='spicy'");
    expect(samplePrompt).toContain("spiceMax = X.spice_level - 1");
    expect(samplePrompt.indexOf("Reply in the language")).toBeLessThan(
      samplePrompt.indexOf("If there is no concrete dish"),
    );
    expect(samplePrompt).toContain(
      "For an empty cart and 'make it two', ask exactly: 'Which dish would you like two of?'",
    );

    // Empty search returns structured diagnostics + available_cuisines_in_city
    const hyderabadUser = await signupUser(ctx.db, {
      email: "hyd-diag@example.com",
      password: "password-12345",
      name: "Hyd User",
      city: "Hyderabad",
      diet: "veg",
      allergens: ["soy"],
    });
    const zeroSearch = await runTwiggyTool(
      searchRestaurantsTool,
      ctx.db,
      hyderabadUser.user.id,
      { cuisine: "chinese" },
    );
    expect(zeroSearch.isError).toBeFalsy();
    const zeroDiag = (
      zeroSearch.structuredContent as {
        diagnostics?: {
          restaurants_matching_query: number;
          available_cuisines_in_city: string[];
          query_match_type: string;
        };
      }
    ).diagnostics;
    expect(zeroDiag?.restaurants_matching_query).toBe(0);
    expect(zeroDiag?.query_match_type).toBe("none");
    expect(zeroDiag?.available_cuisines_in_city).toEqual([
      "Biryani",
      "Healthy",
      "Seafood",
      "South Indian",
    ]);
    expect(zeroSearch.content[0]?.text).toContain("available_cuisines_in_city");

    // get_menu tool defaults to 12 dishes with offset & "more not shown"
    const pagedMenu = await runTwiggyTool(getMenuTool, ctx.db, aliceId, {
      restaurant_id: "R001",
    });
    expect(pagedMenu.isError).toBeFalsy();
    const pagedData = pagedMenu.structuredContent as {
      dishes: unknown[];
      total_dishes: number;
      more_not_shown: number;
    };
    expect(pagedData.dishes.length).toBeLessThanOrEqual(12);
    if (pagedData.total_dishes > 12) {
      expect(pagedData.more_not_shown).toBe(pagedData.total_dishes - 12);
      expect(pagedMenu.content[0]?.text).toContain("more not shown");
    }

    // spice enum and spiceMax filtering in search and menu
    const mildSearch = await searchRestaurants(ctx.db, aliceId, {
      spice: "mild",
      limit: 20,
    });
    expect(mildSearch.restaurants.length).toBeGreaterThan(0);
    for (const r of mildSearch.restaurants) {
      expect(
        r.matching_dishes.every((d) => d.spice_level >= 0 && d.spice_level <= 1),
      ).toBe(true);
    }

    const menuMax2 = await getMenu(ctx.db, aliceId, "R001", { spiceMax: 2 });
    expect(menuMax2.dishes.length).toBeGreaterThan(0);
    expect(menuMax2.dishes.every((d) => d.spice_level <= 2)).toBe(true);

    // Cart and preview structured output + text summary include spice_level, veg_type, allergens
    await clearCart(ctx.db, aliceId);
    const added = await runTwiggyTool(addToCartTool, ctx.db, aliceId, {
      dish_id: "D0001",
      qty: 1,
    });
    expect(added.isError).toBeFalsy();
    expect(added.content[0]?.text).toContain("veg · spice 4/5");

    const preview = await runTwiggyTool(previewOrderTool, ctx.db, aliceId, {});
    expect(preview.isError).toBeFalsy();
    const previewItems = (
      preview.structuredContent as {
        items: Array<{
          dish_id: string;
          veg_type: string;
          spice_level: number;
          allergens: string[];
        }>;
      }
    ).items;
    expect(previewItems[0]).toMatchObject({
      dish_id: "D0001",
      veg_type: "veg",
      spice_level: 4,
      allergens: [],
    });
    expect(preview.content[0]?.text).toContain("veg · spice 4/5");

    // Per-request max_total cap appears in preview summary text
    const cappedPreview = await runTwiggyTool(
      previewOrderTool,
      ctx.db,
      aliceId,
      { max_total: 150 },
    );
    expect(cappedPreview.isError).toBeFalsy();
    expect(cappedPreview.content[0]?.text).toContain(
      "EXTRA CONFIRMATION REQUIRED (OVER_REQUEST_CAP: ₹343 > ₹150)",
    );

    // Swap order of operations: failed add (D0002 is nonveg for veg Alice) keeps D0001 intact!
    const failedSwapAdd = await runTwiggyTool(addToCartTool, ctx.db, aliceId, {
      dish_id: "D0002",
      qty: 1,
    });
    expect(failedSwapAdd.isError).toBe(true);
    const intactCart = await getCart(ctx.db, aliceId);
    expect(intactCart.items.map((i) => i.dish_id)).toEqual(["D0001"]);

    // Successful swap: add milder veg dish (D0005, spice 2) FIRST, then remove D0001 (qty 0)
    const swapAdd = await runTwiggyTool(addToCartTool, ctx.db, aliceId, {
      dish_id: "D0005",
      qty: 1,
    });
    expect(swapAdd.isError).toBeFalsy();
    const swapRemove = await runTwiggyTool(updateCartItemTool, ctx.db, aliceId, {
      dish_id: "D0001",
      quantity: 0,
    });
    expect(swapRemove.isError).toBeFalsy();
    const swappedCart = await getCart(ctx.db, aliceId);
    expect(swappedCart.items.map((i) => i.dish_id)).toEqual(["D0005"]);
  });
});
