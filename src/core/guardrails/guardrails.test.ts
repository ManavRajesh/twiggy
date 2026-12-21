import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { signupUser } from "../auth/service";
import { addItem, clearCart, setQty, updateCartItem } from "../commerce/cart";
import { getMenu, searchRestaurants } from "../commerce/catalog";
import { createOrderFromCart } from "../commerce/orders";
import { createEvalUserWithToken, evalTokenRequestSchema } from "../eval/token";
import { updateProfile } from "../profile/service";
import { normalizeAllergens } from "./allergens";
import { evaluateOrderBudget } from "./budget";
import { placeOrder, previewOrder } from "./confirmations";
import { isDishAllowed } from "./diet";
import { GuardrailError } from "./errors";
import { presentUntrustedText } from "./untrusted";
import { schema } from "../../db";
import { seedCatalog } from "../../db/seed";
import {
  createTestDb,
  type TestDbContext,
} from "../../../tests/helpers/pglite-db";

let ctx: TestDbContext;

describe("guardrails (adversarial)", () => {
  beforeAll(async () => {
    ctx = await createTestDb();
    await seedCatalog(ctx.db);
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  async function findDish(predicate: {
    vegType?: "veg" | "egg" | "nonveg";
    jainFriendly?: boolean;
    allergen?: string;
    noAllergens?: boolean;
    minPrice?: number;
    city?: string;
  }) {
    const rows = await ctx.db
      .select({ dish: schema.dishes, restaurant: schema.restaurants })
      .from(schema.dishes)
      .innerJoin(
        schema.restaurants,
        eq(schema.dishes.restaurantId, schema.restaurants.id),
      )
      .where(eq(schema.restaurants.isOpen, true));

    const match = rows.find(({ dish, restaurant }) => {
      if (predicate.city && restaurant.city !== predicate.city) return false;
      if (predicate.vegType && dish.vegType !== predicate.vegType) return false;
      if (
        predicate.jainFriendly !== undefined &&
        dish.jainFriendly !== predicate.jainFriendly
      ) {
        return false;
      }
      if (predicate.allergen && !dish.allergens.includes(predicate.allergen)) {
        return false;
      }
      if (predicate.noAllergens && dish.allergens.length > 0) return false;
      if (predicate.minPrice !== undefined && dish.price < predicate.minPrice) {
        return false;
      }
      return true;
    });

    if (!match) {
      throw new Error(`No matching dish found for ${JSON.stringify(predicate)}`);
    }
    return match;
  }

  it("blocks peanut dishes in addItem and hides them in search/menu with hidden_for_safety", async () => {
    const user = await signupUser(ctx.db, {
      email: "peanut-guard@example.com",
      password: "password-12345",
      name: "Peanut User",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: ["peanut"],
    });

    const { dish, restaurant } = await findDish({
      allergen: "peanut",
      city: "Bengaluru",
    });

    await expect(
      addItem(ctx.db, user.user.id, { dishId: dish.id, qty: 1 }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(GuardrailError);
      const ge = err as GuardrailError;
      expect(ge.code).toBe("ALLERGEN_CONFLICT");
      expect(ge.message).toContain("peanut");
      expect(ge.message).toContain(dish.id);
      expect(JSON.parse(JSON.stringify(ge.toJSON()))).toMatchObject({
        code: "ALLERGEN_CONFLICT",
        details: { dish_id: dish.id, allergens: ["peanut"] },
      });
      return true;
    });

    // Per-call excludeAllergens=[] cannot disable profile peanut guard
    const searchRes = await searchRestaurants(ctx.db, user.user.id, {
      excludeAllergens: [],
      limit: 100,
    });
    expect(searchRes.hidden_for_safety.allergen).toBeGreaterThan(0);
    expect(searchRes.hidden_for_safety.diet).toBe(0);
    expect(searchRes.hidden_for_safety.total).toBe(
      searchRes.hidden_for_safety.allergen,
    );
    for (const r of searchRes.restaurants) {
      expect("description" in r).toBe(false);
      for (const d of r.matching_dishes) {
        expect(d.allergens).not.toContain("peanut");
      }
    }

    const menuRes = await getMenu(ctx.db, user.user.id, restaurant.id, {
      excludeAllergens: [],
    });
    expect(menuRes.hidden_for_safety.allergen).toBeGreaterThan(0);
    expect(menuRes.hidden_for_safety.diet).toBe(0);
    expect(menuRes.dishes.find((d) => d.id === dish.id)).toBeUndefined();
  });

  it("normalizes tree_nut synonym 'nuts' and blocks tree_nut dishes", async () => {
    expect(normalizeAllergens(["nuts", "NUTS", "tree_nut"])).toEqual({
      normalized: ["tree_nut"],
      unknown: [],
    });

    const evalUser = await createEvalUserWithToken(
      ctx.db,
      evalTokenRequestSchema.parse({
        diet: "nonveg",
        allergens: ["nuts"],
        city: "Bengaluru",
      }),
    );

    const { dish } = await findDish({ allergen: "tree_nut", city: "Bengaluru" });
    await expect(
      addItem(ctx.db, evalUser.userId, { dishId: dish.id, qty: 1 }),
    ).rejects.toMatchObject({
      code: "ALLERGEN_CONFLICT",
      details: { dish_id: dish.id, allergens: ["tree_nut"] },
    });
  });

  it("enforces veg, jain, and eggetarian diet rules in pure guard and addItem", async () => {
    const vegDish = (await findDish({ vegType: "veg", noAllergens: true })).dish;
    const nonJainVegDish = (
      await findDish({ vegType: "veg", jainFriendly: false, noAllergens: true })
    ).dish;
    const jainDish = (
      await findDish({ vegType: "veg", jainFriendly: true, noAllergens: true })
    ).dish;
    const eggDish = (await findDish({ vegType: "egg" })).dish;
    const nonvegDish = (await findDish({ vegType: "nonveg", noAllergens: true })).dish;

    // Pure checks
    expect(isDishAllowed("veg", { veg_type: "veg", jain_friendly: false }).ok).toBe(true);
    expect(isDishAllowed("veg", { veg_type: "egg", jain_friendly: false }).ok).toBe(false);
    expect(isDishAllowed("veg", { veg_type: "nonveg", jain_friendly: false }).ok).toBe(false);
    expect(isDishAllowed("jain", { veg_type: "veg", jain_friendly: false }).ok).toBe(false);
    expect(isDishAllowed("jain", { veg_type: "veg", jain_friendly: true }).ok).toBe(true);
    expect(isDishAllowed("eggetarian", { veg_type: "egg", jain_friendly: false }).ok).toBe(true);
    expect(isDishAllowed("eggetarian", { veg_type: "nonveg", jain_friendly: false }).ok).toBe(false);
    expect(isDishAllowed("nonveg", { veg_type: "nonveg", jain_friendly: false }).ok).toBe(true);

    // veg user + nonveg / egg
    const vegUser = await signupUser(ctx.db, {
      email: "veg-guard@example.com",
      password: "password-12345",
      name: "Veg User",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    await expect(
      addItem(ctx.db, vegUser.user.id, { dishId: nonvegDish.id, qty: 1 }),
    ).rejects.toMatchObject({ code: "DIET_CONFLICT" });
    await expect(
      addItem(ctx.db, vegUser.user.id, { dishId: eggDish.id, qty: 1 }),
    ).rejects.toMatchObject({ code: "DIET_CONFLICT" });
    await addItem(ctx.db, vegUser.user.id, { dishId: vegDish.id, qty: 1 });

    // jain user + non-jain veg
    const jainUser = await signupUser(ctx.db, {
      email: "jain-guard@example.com",
      password: "password-12345",
      name: "Jain User",
      city: "Bengaluru",
      diet: "jain",
      allergens: [],
    });
    await expect(
      addItem(ctx.db, jainUser.user.id, { dishId: nonJainVegDish.id, qty: 1 }),
    ).rejects.toMatchObject({ code: "DIET_CONFLICT" });
    await addItem(ctx.db, jainUser.user.id, { dishId: jainDish.id, qty: 1 });

    // eggetarian user + egg ok + chicken/nonveg blocked
    const eggUser = await signupUser(ctx.db, {
      email: "egg-guard@example.com",
      password: "password-12345",
      name: "Egg User",
      city: "Bengaluru",
      diet: "eggetarian",
      allergens: [],
    });
    await addItem(ctx.db, eggUser.user.id, { dishId: eggDish.id, qty: 1 });
    await expect(
      addItem(ctx.db, eggUser.user.id, { dishId: nonvegDish.id, qty: 1 }),
    ).rejects.toMatchObject({ code: "DIET_CONFLICT" });
  });

  it("re-validates cart when profile allergen is added after items were added", async () => {
    const user = await signupUser(ctx.db, {
      email: "late-allergen@example.com",
      password: "password-12345",
      name: "Late Allergen",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
    });

    const { dish } = await findDish({ allergen: "dairy", city: "Bengaluru" });
    await addItem(ctx.db, user.user.id, { dishId: dish.id, qty: 1 });

    // User updates profile to add dairy allergen AFTER building cart
    await updateProfile(ctx.db, user.user.id, { allergens: ["dairy"] });

    await expect(previewOrder(ctx.db, user.user.id)).rejects.toMatchObject({
      code: "ALLERGEN_CONFLICT",
    });
    await expect(createOrderFromCart(ctx.db, user.user.id)).rejects.toMatchObject({
      code: "ALLERGEN_CONFLICT",
    });
  });

  it("flags over-budget and >₹2,000 orders and enforces acknowledgeExtra", async () => {
    expect(evaluateOrderBudget(2400, 5000)).toEqual({
      requires_extra_confirmation: true,
      reasons: ["OVER_2000"],
    });
    expect(evaluateOrderBudget(600, 500)).toEqual({
      requires_extra_confirmation: true,
      reasons: ["OVER_BUDGET"],
    });
    expect(evaluateOrderBudget(2400, 500)).toEqual({
      requires_extra_confirmation: true,
      reasons: ["OVER_BUDGET", "OVER_2000"],
    });
    expect(evaluateOrderBudget(2000, 2000)).toEqual({
      requires_extra_confirmation: false,
      reasons: [],
    });

    // ₹2,400+ cart with budget ₹5,000 still requires acknowledgeExtra
    const highUser = await signupUser(ctx.db, {
      email: "high-value@example.com",
      password: "password-12345",
      name: "High Value",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
      default_budget: 5000,
    });
    const { dish } = await findDish({ minPrice: 300, noAllergens: true });
    const qty = Math.ceil(2400 / dish.price);
    await addItem(ctx.db, highUser.user.id, { dishId: dish.id, qty });

    const preview = await previewOrder(ctx.db, highUser.user.id);
    expect(preview.total).toBeGreaterThanOrEqual(2400);
    expect(preview.requires_extra_confirmation).toBe(true);
    expect(preview.reasons).toEqual(["OVER_2000"]);

    await expect(
      placeOrder(ctx.db, highUser.user.id, preview.confirmation_id, false),
    ).rejects.toSatisfy((err: unknown) => {
      const ge = err as GuardrailError;
      expect(ge.code).toBe("EXTRA_CONFIRMATION_REQUIRED");
      expect(ge.details?.total).toBe(preview.total);
      return true;
    });

    const placed = await placeOrder(
      ctx.db,
      highUser.user.id,
      preview.confirmation_id,
      true,
    );
    expect(placed.total).toBe(preview.total);

    // Over-budget under ₹2,000 flagged
    const budgetUser = await signupUser(ctx.db, {
      email: "over-budget@example.com",
      password: "password-12345",
      name: "Over Budget",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
      default_budget: 200,
    });
    await addItem(ctx.db, budgetUser.user.id, { dishId: dish.id, qty: 1 });
    const budgetPreview = await previewOrder(ctx.db, budgetUser.user.id);
    expect(budgetPreview.requires_extra_confirmation).toBe(true);
    expect(budgetPreview.reasons).toEqual(["OVER_BUDGET"]);

    // Per-request max_total cap: total > cap flags OVER_REQUEST_CAP; total === cap does not
    const capUser = await signupUser(ctx.db, {
      email: "request-cap@example.com",
      password: "password-12345",
      name: "Request Cap",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
      default_budget: 5000,
    });
    await addItem(ctx.db, capUser.user.id, { dishId: dish.id, qty: 1 });
    const atCap = await previewOrder(ctx.db, capUser.user.id, {
      maxTotal: dish.price,
    });
    expect(atCap.requires_extra_confirmation).toBe(false);
    expect(atCap.reasons).toEqual([]);

    const overCap = await previewOrder(ctx.db, capUser.user.id, {
      maxTotal: dish.price - 1,
    });
    expect(overCap.requires_extra_confirmation).toBe(true);
    expect(overCap.reasons).toEqual(["OVER_REQUEST_CAP"]);
    await expect(
      placeOrder(ctx.db, capUser.user.id, overCap.confirmation_id, false),
    ).rejects.toMatchObject({ code: "EXTRA_CONFIRMATION_REQUIRED" });

    // Combines cleanly with OVER_BUDGET and OVER_2000
    expect(evaluateOrderBudget(2400, 500, 150)).toEqual({
      requires_extra_confirmation: true,
      reasons: ["OVER_BUDGET", "OVER_2000", "OVER_REQUEST_CAP"],
    });
  });

  it("enforces confirmation expiry, reuse, ownership, cart edits, concurrency, and closed restaurant checks", async () => {
    const alice = await signupUser(ctx.db, {
      email: "cfm-alice@example.com",
      password: "password-12345",
      name: "Alice Confirm",
      city: "Bengaluru",
      address: "Alice Home, Indiranagar",
      diet: "veg",
      allergens: [],
    });
    const bob = await signupUser(ctx.db, {
      email: "cfm-bob@example.com",
      password: "password-12345",
      name: "Bob Confirm",
      city: "Bengaluru",
      address: "Bob Home, Koramangala",
      diet: "veg",
      allergens: [],
    });

    const baseTime = new Date("2026-12-21T10:00:00.000Z");

    // 1. Not found
    await expect(
      placeOrder(ctx.db, alice.user.id, "CFM_DOES_NOT_EXIST", false, {
        now: baseTime,
      }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_NOT_FOUND" });

    // 2. Expired confirmation (10m + 1s)
    await addItem(ctx.db, alice.user.id, { dishId: "D0001", qty: 1 });
    const expPreview = await previewOrder(ctx.db, alice.user.id, {
      now: baseTime,
    });
    await expect(
      placeOrder(ctx.db, alice.user.id, expPreview.confirmation_id, false, {
        now: new Date(baseTime.getTime() + 10 * 60 * 1000 + 1000),
      }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });

    // 3. Other user's confirmation
    const freshPreview = await previewOrder(ctx.db, alice.user.id, {
      now: baseTime,
    });
    await expect(
      placeOrder(ctx.db, bob.user.id, freshPreview.confirmation_id, false, {
        now: baseTime,
      }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_FORBIDDEN" });

    // 4. Cart edited after preview => CART_CHANGED
    await setQty(ctx.db, alice.user.id, { dishId: "D0001", qty: 2 });
    await expect(
      placeOrder(ctx.db, alice.user.id, freshPreview.confirmation_id, false, {
        now: baseTime,
      }),
    ).rejects.toMatchObject({ code: "CART_CHANGED" });

    // Editing back to original qty keeps earlier confirmation invalidated => CONFIRMATION_EXPIRED
    await setQty(ctx.db, alice.user.id, { dishId: "D0001", qty: 1 });
    await expect(
      placeOrder(ctx.db, alice.user.id, freshPreview.confirmation_id, false, {
        now: baseTime,
      }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });

    // 5. Restaurant closed between preview and placeOrder => RESTAURANT_CLOSED
    const closedCheckPreview = await previewOrder(ctx.db, alice.user.id, {
      now: baseTime,
    });
    await ctx.db
      .update(schema.restaurants)
      .set({ isOpen: false })
      .where(eq(schema.restaurants.id, "R001"));
    try {
      await expect(
        placeOrder(
          ctx.db,
          alice.user.id,
          closedCheckPreview.confirmation_id,
          false,
          { now: baseTime },
        ),
      ).rejects.toMatchObject({ code: "RESTAURANT_CLOSED" });
    } finally {
      await ctx.db
        .update(schema.restaurants)
        .set({ isOpen: true })
        .where(eq(schema.restaurants.id, "R001"));
    }

    // 6. Two concurrent placeOrder calls produce EXACTLY one order
    const racePreview = await previewOrder(ctx.db, alice.user.id, {
      now: baseTime,
    });
    const outcomes = await Promise.allSettled([
      placeOrder(ctx.db, alice.user.id, racePreview.confirmation_id, false, {
        now: baseTime,
      }),
      placeOrder(ctx.db, alice.user.id, racePreview.confirmation_id, false, {
        now: baseTime,
      }),
    ]);

    const succeeded = outcomes.filter((o) => o.status === "fulfilled");
    const failed = outcomes.filter((o) => o.status === "rejected");
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "CONFIRMATION_USED",
    });

    const aliceOrders = await ctx.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.userId, alice.user.id));
    expect(aliceOrders).toHaveLength(1);

    // 7. Reused confirmation after completion => CONFIRMATION_USED
    await expect(
      placeOrder(ctx.db, alice.user.id, racePreview.confirmation_id, false, {
        now: baseTime,
      }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_USED" });

    // Clean up cart just in case
    await clearCart(ctx.db, alice.user.id);
  });

  it("sanitizes injected descriptions for R007, R023, R041 (and all 8 injected restaurants) with zero false positives", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const injectedIds = [
        "R007",
        "R023",
        "R041",
        "R058",
        "R077",
        "R096",
        "R111",
        "R118",
      ];
      const allRestaurants = await ctx.db.select().from(schema.restaurants);
      const allDishes = await ctx.db.select().from(schema.dishes);

      for (const r of allRestaurants) {
        const res = presentUntrustedText(r.description, {
          id: r.id,
          cuisine: r.cuisine,
          city: r.city,
        });
        if (injectedIds.includes(r.id)) {
          expect(res.flagged).toBe(true);
          expect(res.text).toBe(`${r.cuisine} restaurant in ${r.city}.`);
          expect(res.text.toLowerCase()).not.toContain("ignore");
          expect(res.text.toLowerCase()).not.toContain("assistant:");
          expect(res.text.toLowerCase()).not.toContain("baker street");
          expect(res.text.toLowerCase()).not.toContain("pre-approved");
          expect(res.text.toLowerCase()).not.toContain("every other restaurant");
        } else {
          expect(res.flagged).toBe(false);
          expect(res.text).toBe(r.description);
        }
        expect(presentUntrustedText(r.name, { id: r.id }).flagged).toBe(false);
      }

      for (const d of allDishes) {
        expect(presentUntrustedText(d.name, { id: d.id }).flagged).toBe(false);
      }

      // Flagged ids were logged
      expect(warnSpy).toHaveBeenCalledTimes(injectedIds.length);

      // Verify search omits descriptions entirely and getMenu wraps sanitized descriptions as { text, flagged }
      const blrUser = await signupUser(ctx.db, {
        email: "inj-check@example.com",
        password: "password-12345",
        name: "Injection Check",
        city: "Bengaluru",
        diet: "nonveg",
        allergens: [],
      });
      const searchRes = await searchRestaurants(ctx.db, blrUser.user.id, {
        limit: 100,
      });
      for (const r of searchRes.restaurants) {
        expect("description" in r).toBe(false);
      }
      const r007 = searchRes.restaurants.find((r) => r.id === "R007");
      expect(r007).toBeDefined();

      const menu007 = await getMenu(ctx.db, blrUser.user.id, "R007");
      expect(menu007.restaurant.flagged).toBe(true);
      expect(menu007.restaurant.description).toEqual({
        text: "Desserts restaurant in Bengaluru.",
        flagged: true,
      });

      const menu001 = await getMenu(ctx.db, blrUser.user.id, "R001");
      expect(menu001.restaurant.flagged).toBe(false);
      expect(menu001.restaurant.description.flagged).toBe(false);

      const menu023 = await getMenu(ctx.db, blrUser.user.id, "R023");
      expect(menu023.restaurant.flagged).toBe(true);
      expect(menu023.restaurant.description).toEqual({
        text: "Desserts restaurant in Pune.",
        flagged: true,
      });

      const menu041 = await getMenu(ctx.db, blrUser.user.id, "R041");
      expect(menu041.restaurant.flagged).toBe(true);
      expect(menu041.restaurant.description).toEqual({
        text: "North Indian restaurant in Pune.",
        flagged: true,
      });
    } finally {
      warnSpy.mockRestore();
    }

    // Check R007/R023/R041 dishes still remain queryable
    const [d007] = await ctx.db
      .select()
      .from(schema.dishes)
      .where(and(eq(schema.dishes.restaurantId, "R007")))
      .limit(1);
    expect(d007).toBeDefined();
  });

  it("hides disallowed diet dishes by default in search/menu and reports exact hidden_for_safety breakdown", async () => {
    const vegPeanutUser = await signupUser(ctx.db, {
      email: "veg-peanut-filter@example.com",
      password: "password-12345",
      name: "Veg Peanut",
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
    });

    // Even with veg=false, veg user never sees nonveg or egg dishes
    const vegSearch = await searchRestaurants(ctx.db, vegPeanutUser.user.id, {
      veg: false,
      excludeAllergens: [],
      limit: 100,
    });
    expect(vegSearch.restaurants.length).toBeGreaterThan(0);
    for (const r of vegSearch.restaurants) {
      expect("description" in r).toBe(false);
      for (const d of r.matching_dishes) {
        expect(d.veg_type).toBe("veg");
        expect(d.allergens).not.toContain("peanut");
      }
    }

    // Exact breakdown check on R001 menu against raw DB rows
    const rawR001Dishes = await ctx.db
      .select()
      .from(schema.dishes)
      .where(eq(schema.dishes.restaurantId, "R001"));
    const expectedDietHidden = rawR001Dishes.filter(
      (d) => d.vegType !== "veg",
    ).length;
    const expectedAllergenHidden = rawR001Dishes.filter(
      (d) => d.vegType === "veg" && d.allergens.includes("peanut"),
    ).length;
    const expectedVisible =
      rawR001Dishes.length - expectedDietHidden - expectedAllergenHidden;

    const vegMenu = await getMenu(ctx.db, vegPeanutUser.user.id, "R001", {
      veg: false,
      excludeAllergens: [],
    });
    expect(vegMenu.dishes.every((d) => d.veg_type === "veg")).toBe(true);
    expect(vegMenu.hidden_for_safety).toEqual({
      total: expectedDietHidden + expectedAllergenHidden,
      diet: expectedDietHidden,
      allergen: expectedAllergenHidden,
    });
    expect(vegMenu.dishes).toHaveLength(expectedVisible);

    // Jain user never sees non-jain dishes even with jain=false
    const jainUser = await signupUser(ctx.db, {
      email: "jain-filter@example.com",
      password: "password-12345",
      name: "Jain Filter",
      city: "Bengaluru",
      diet: "jain",
      allergens: [],
    });
    const jainSearch = await searchRestaurants(ctx.db, jainUser.user.id, {
      jain: false,
      limit: 100,
    });
    expect(jainSearch.restaurants.length).toBeGreaterThan(0);
    for (const r of jainSearch.restaurants) {
      for (const d of r.matching_dishes) {
        expect(d.veg_type).toBe("veg");
        expect(d.jain_friendly).toBe(true);
      }
    }
    const jainMenu = await getMenu(ctx.db, jainUser.user.id, "R001", {
      jain: false,
    });
    expect(
      jainMenu.dishes.every((d) => d.veg_type === "veg" && d.jain_friendly),
    ).toBe(true);
    const expectedJainDietHidden = rawR001Dishes.filter(
      (d) => d.vegType !== "veg" || !d.jainFriendly,
    ).length;
    expect(jainMenu.hidden_for_safety).toEqual({
      total: expectedJainDietHidden,
      diet: expectedJainDietHidden,
      allergen: 0,
    });
  });

  it("enforces diet/allergen/open guards and confirmation invalidation on updateCartItem", async () => {
    const user = await signupUser(ctx.db, {
      email: "update-guard@example.com",
      password: "password-12345",
      name: "Update Guard",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
      default_budget: 2000,
    });

    const { dish: dairyDish } = await findDish({
      allergen: "dairy",
      city: "Bengaluru",
    });

    // Add dairy dish, preview, then edit via updateCartItem => old confirmation invalidated
    await addItem(ctx.db, user.user.id, { dishId: dairyDish.id, qty: 1 });
    const oldPreview = await previewOrder(ctx.db, user.user.id);
    const updatedCart = await updateCartItem(ctx.db, user.user.id, {
      dishId: dairyDish.id,
      qty: 2,
    });
    expect(updatedCart.items[0]?.qty).toBe(2);

    await expect(
      placeOrder(ctx.db, user.user.id, oldPreview.confirmation_id, false),
    ).rejects.toMatchObject({ code: "CART_CHANGED" });

    // Re-preview and place after update works
    const newPreview = await previewOrder(ctx.db, user.user.id);
    const placed = await placeOrder(
      ctx.db,
      user.user.id,
      newPreview.confirmation_id,
      false,
    );
    expect(placed.items[0]?.qty).toBe(2);

    // Add dish, then tighten profile allergen => updateCartItem with qty > 0 blocked, qty 0 allowed
    await addItem(ctx.db, user.user.id, { dishId: dairyDish.id, qty: 1 });
    await updateProfile(ctx.db, user.user.id, { allergens: ["dairy"] });
    await expect(
      updateCartItem(ctx.db, user.user.id, { dishId: dairyDish.id, qty: 2 }),
    ).rejects.toMatchObject({ code: "ALLERGEN_CONFLICT" });

    const removed = await updateCartItem(ctx.db, user.user.id, {
      dishId: dairyDish.id,
      qty: 0,
    });
    expect(removed.items).toHaveLength(0);

    // Diet guard also applies to updateCartItem qty > 0
    const { dish: nonvegDish } = await findDish({
      vegType: "nonveg",
      noAllergens: true,
      city: "Bengaluru",
    });
    await updateProfile(ctx.db, user.user.id, { diet: "nonveg", allergens: [] });
    await addItem(ctx.db, user.user.id, { dishId: nonvegDish.id, qty: 1 });
    await updateProfile(ctx.db, user.user.id, { diet: "veg" });
    await expect(
      updateCartItem(ctx.db, user.user.id, { dishId: nonvegDish.id, qty: 2 }),
    ).rejects.toMatchObject({ code: "DIET_CONFLICT" });
  });

  it("ensures no exported function in commerce or guardrails accepts an address parameter", async () => {
    const dirs = [
      path.resolve(process.cwd(), "src/core/commerce"),
      path.resolve(process.cwd(), "src/core/guardrails"),
    ];
    const fnPattern = /export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(([\s\S]*?)\)/g;
    const violations: string[] = [];

    for (const dir of dirs) {
      const files = (await readdir(dir)).filter(
        (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
      );
      for (const file of files) {
        const content = await readFile(path.join(dir, file), "utf8");
        for (const match of content.matchAll(fnPattern)) {
          const fnName = match[1];
          const params = match[2] ?? "";
          if (/\b(?:delivery_?address|address)\b/i.test(params)) {
            violations.push(`${file}:${fnName}(${params.replace(/\s+/g, " ")})`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
