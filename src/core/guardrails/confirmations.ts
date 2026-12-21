import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { schema, type TwiggyDb } from "../../db";
import { allergenSchema, vegTypeSchema } from "../data/schemas";
import { computeCartEtaMinutes, computeTravelMinutes } from "../commerce/eta";
import { createOrderFromCartInTx } from "../commerce/orders";
import { orderViewSchema, type OrderView } from "../commerce/schemas";
import { getProfile } from "../profile/service";
import { assertNoAllergenConflict } from "./allergens";
import { evaluateOrderBudget } from "./budget";
import { assertDishAllowedForDiet } from "./diet";
import { GuardrailError } from "./errors";
import { presentUntrustedText } from "./untrusted";

export const CONFIRMATION_TTL_MS = 10 * 60 * 1000; // 10 minutes

export const previewOrderResultSchema = z.object({
  confirmation_id: z.string(),
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    is_open: z.boolean(),
    flagged: z.boolean(),
  }),
  items: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      veg_type: vegTypeSchema,
      spice_level: z.number().int().min(0).max(5),
      allergens: z.array(allergenSchema),
      qty: z.number().int().positive(),
      unit_price: z.number().int().nonnegative(),
      line_total: z.number().int().nonnegative(),
    }),
  ),
  subtotal: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  eta_minutes: z.number().int().positive(),
  travel_minutes: z.number().int().positive(),
  delivery_address: z.string(),
  max_total: z.number().int().positive().nullable(),
  requires_extra_confirmation: z.boolean(),
  reasons: z.array(z.enum(["OVER_BUDGET", "OVER_2000", "OVER_REQUEST_CAP"])),
  expires_at: z.string(),
});

export type PreviewOrderResult = z.infer<typeof previewOrderResultSchema>;

export const placeOrderInputSchema = z
  .object({
    confirmationId: z.string().trim().min(1),
    acknowledgeExtra: z.boolean().default(false),
  })
  .strict();

export interface OrderPreviewOptions {
  now?: Date;
  maxTotal?: number;
}

export interface PlaceOrderOptions {
  now?: Date;
  orderSpeed?: number;
}

function hashCartSnapshot(
  restaurantId: string,
  destinationSnapshot: string,
  total: number,
  items: Array<{ dish_id: string; qty: number; price: number }>,
): string {
  const sortedItems = [...items]
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
    .map((item) => [item.dish_id, item.qty, item.price]);

  const payload = JSON.stringify({
    restaurant_id: restaurantId,
    destination: destinationSnapshot,
    total,
    items: sortedItems,
  });

  return createHash("sha256").update(payload).digest("hex");
}

function generateConfirmationId(): string {
  return `CFM_${randomBytes(18).toString("base64url")}`;
}

export async function invalidateUserConfirmations(
  tx: TwiggyDb,
  userId: string,
): Promise<void> {
  await tx
    .update(schema.confirmations)
    .set({ expiresAt: new Date(0) })
    .where(
      and(
        eq(schema.confirmations.userId, userId),
        isNull(schema.confirmations.usedAt),
      ),
    );
}

async function loadValidatedCartRows(
  tx: TwiggyDb,
  userId: string,
  profile: Awaited<ReturnType<typeof getProfile>>,
) {
  const [cart] = await tx
    .select()
    .from(schema.carts)
    .where(
      and(eq(schema.carts.userId, userId), eq(schema.carts.status, "active")),
    )
    .limit(1);

  if (!cart) {
    throw new GuardrailError(400, "CART_EMPTY", "Cart is empty");
  }

  const rows = await tx
    .select({
      qty: schema.cartItems.qty,
      dish: schema.dishes,
      restaurant: schema.restaurants,
    })
    .from(schema.cartItems)
    .innerJoin(schema.dishes, eq(schema.cartItems.dishId, schema.dishes.id))
    .innerJoin(
      schema.restaurants,
      eq(schema.dishes.restaurantId, schema.restaurants.id),
    )
    .where(eq(schema.cartItems.cartId, cart.id))
    .orderBy(asc(schema.dishes.id));

  if (rows.length === 0) {
    throw new GuardrailError(400, "CART_EMPTY", "Cart is empty");
  }

  const restaurant = rows[0]!.restaurant;
  const mismatch = rows.find((row) => row.restaurant.id !== restaurant.id);
  if (mismatch) {
    throw new GuardrailError(
      409,
      "CART_RESTAURANT_MISMATCH",
      "Cart contains items from multiple restaurants",
      {
        current_restaurant_id: restaurant.id,
        conflicting_restaurant_id: mismatch.restaurant.id,
      },
    );
  }

  if (!restaurant.isOpen) {
    throw new GuardrailError(
      409,
      "RESTAURANT_CLOSED",
      `Restaurant "${restaurant.id}" is currently closed`,
      { restaurant_id: restaurant.id },
    );
  }

  for (const row of rows) {
    assertDishAllowedForDiet(profile.diet, {
      id: row.dish.id,
      name: row.dish.name,
      veg_type: row.dish.vegType,
      jain_friendly: row.dish.jainFriendly,
    });
    assertNoAllergenConflict(profile.allergens, {
      id: row.dish.id,
      allergens: row.dish.allergens,
    });
  }

  const travelMinutes = computeTravelMinutes(
    { lat: profile.lat, lng: profile.lng },
    { lat: restaurant.lat, lng: restaurant.lng },
  );
  const etaMinutes = computeCartEtaMinutes(
    rows.map((r) => ({ prepMinutes: r.dish.prepMinutes })),
    travelMinutes,
  );
  const total = rows.reduce((sum, r) => sum + r.dish.price * r.qty, 0);
  const cartHash = hashCartSnapshot(
    restaurant.id,
    profile.address,
    total,
    rows.map((r) => ({
      dish_id: r.dish.id,
      qty: r.qty,
      price: r.dish.price,
    })),
  );

  return { cart, rows, restaurant, travelMinutes, etaMinutes, total, cartHash };
}

export async function previewOrder(
  db: TwiggyDb,
  userId: string,
  options: OrderPreviewOptions = {},
): Promise<PreviewOrderResult> {
  const now = options.now ?? new Date();
  const maxTotal =
    options.maxTotal !== undefined
      ? z.number().int().positive().parse(options.maxTotal)
      : null;
  const profile = await getProfile(db, userId);

  return db.transaction(async (tx) => {
    const { rows, restaurant, travelMinutes, etaMinutes, total, cartHash } =
      await loadValidatedCartRows(tx, userId, profile);

    const budgetCheck = evaluateOrderBudget(
      total,
      profile.default_budget,
      maxTotal,
    );
    const confirmationId = generateConfirmationId();
    const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);

    await tx.insert(schema.confirmations).values({
      id: confirmationId,
      userId,
      cartHash,
      total,
      requiresExtraConfirmation: budgetCheck.requires_extra_confirmation,
      expiresAt,
      usedAt: null,
    });

    const restName = presentUntrustedText(restaurant.name, {
      id: restaurant.id,
      cuisine: restaurant.cuisine,
      city: restaurant.city,
      fallbackText: `${restaurant.cuisine} restaurant in ${restaurant.city}.`,
    });

    return previewOrderResultSchema.parse({
      confirmation_id: confirmationId,
      restaurant: {
        id: restaurant.id,
        name: restName.text,
        city: restaurant.city,
        is_open: restaurant.isOpen,
        flagged: restName.flagged,
      },
      items: rows.map((r) => {
        const dishName = presentUntrustedText(r.dish.name, {
          id: r.dish.id,
          fallbackText: r.dish.id,
        });
        return {
          dish_id: r.dish.id,
          name: dishName.text,
          veg_type: r.dish.vegType,
          spice_level: r.dish.spiceLevel,
          allergens: r.dish.allergens,
          qty: r.qty,
          unit_price: r.dish.price,
          line_total: r.dish.price * r.qty,
        };
      }),
      subtotal: total,
      total,
      eta_minutes: etaMinutes,
      travel_minutes: travelMinutes,
      delivery_address: profile.address,
      max_total: maxTotal,
      requires_extra_confirmation: budgetCheck.requires_extra_confirmation,
      reasons: budgetCheck.reasons,
      expires_at: expiresAt.toISOString(),
    });
  });
}

export async function placeOrder(
  db: TwiggyDb,
  userId: string,
  confirmationId: string,
  acknowledgeExtra: boolean = false,
  options: PlaceOrderOptions = {},
): Promise<OrderView> {
  const input = placeOrderInputSchema.parse({
    confirmationId,
    acknowledgeExtra,
  });
  const now = options.now ?? new Date();
  const profile = await getProfile(db, userId);

  return db.transaction(async (tx) => {
    const [conf] = await tx
      .select()
      .from(schema.confirmations)
      .where(eq(schema.confirmations.id, input.confirmationId))
      .for("update");

    if (!conf) {
      throw new GuardrailError(
        404,
        "CONFIRMATION_NOT_FOUND",
        "Confirmation not found",
        { confirmation_id: input.confirmationId },
      );
    }

    if (conf.userId !== userId) {
      throw new GuardrailError(
        403,
        "CONFIRMATION_FORBIDDEN",
        "This confirmation belongs to another user",
        { confirmation_id: input.confirmationId },
      );
    }

    if (conf.usedAt !== null) {
      throw new GuardrailError(
        409,
        "CONFIRMATION_USED",
        "Confirmation has already been used",
        { confirmation_id: input.confirmationId },
      );
    }

    // Check current cart hash BEFORE expiry so edits made after preview report CART_CHANGED.
    const [cart] = await tx
      .select()
      .from(schema.carts)
      .where(
        and(eq(schema.carts.userId, userId), eq(schema.carts.status, "active")),
      )
      .limit(1);

    if (!cart) {
      throw new GuardrailError(
        409,
        "CART_CHANGED",
        "Cart changed or was cleared after preview",
        { confirmation_id: input.confirmationId },
      );
    }

    const rawRows = await tx
      .select({
        qty: schema.cartItems.qty,
        dish: schema.dishes,
        restaurant: schema.restaurants,
      })
      .from(schema.cartItems)
      .innerJoin(schema.dishes, eq(schema.cartItems.dishId, schema.dishes.id))
      .innerJoin(
        schema.restaurants,
        eq(schema.dishes.restaurantId, schema.restaurants.id),
      )
      .where(eq(schema.cartItems.cartId, cart.id))
      .orderBy(asc(schema.dishes.id));

    if (rawRows.length === 0) {
      throw new GuardrailError(
        409,
        "CART_CHANGED",
        "Cart changed or was cleared after preview",
        { confirmation_id: input.confirmationId },
      );
    }

    const restaurant = rawRows[0]!.restaurant;
    const total = rawRows.reduce((sum, r) => sum + r.dish.price * r.qty, 0);
    const currentHash = hashCartSnapshot(
      restaurant.id,
      profile.address,
      total,
      rawRows.map((r) => ({
        dish_id: r.dish.id,
        qty: r.qty,
        price: r.dish.price,
      })),
    );

    if (currentHash !== conf.cartHash) {
      throw new GuardrailError(
        409,
        "CART_CHANGED",
        "Cart or delivery profile changed after preview. Please preview your order again.",
        { confirmation_id: input.confirmationId },
      );
    }

    if (conf.expiresAt.getTime() <= now.getTime()) {
      throw new GuardrailError(
        409,
        "CONFIRMATION_EXPIRED",
        "Confirmation has expired or was invalidated. Please preview your order again.",
        { confirmation_id: input.confirmationId },
      );
    }

    // Re-check restaurant availability and all diet/allergen guards at placement time.
    if (!restaurant.isOpen) {
      throw new GuardrailError(
        409,
        "RESTAURANT_CLOSED",
        `Restaurant "${restaurant.id}" is currently closed`,
        { restaurant_id: restaurant.id },
      );
    }

    for (const row of rawRows) {
      assertDishAllowedForDiet(profile.diet, {
        id: row.dish.id,
        name: row.dish.name,
        veg_type: row.dish.vegType,
        jain_friendly: row.dish.jainFriendly,
      });
      assertNoAllergenConflict(profile.allergens, {
        id: row.dish.id,
        allergens: row.dish.allergens,
      });
    }

    const budgetCheck = evaluateOrderBudget(total, profile.default_budget);
    const requiresExtra =
      conf.requiresExtraConfirmation || budgetCheck.requires_extra_confirmation;

    if (requiresExtra && !input.acknowledgeExtra) {
      const reasons =
        budgetCheck.reasons.length > 0
          ? budgetCheck.reasons
          : ["OVER_REQUEST_CAP"];
      throw new GuardrailError(
        409,
        "EXTRA_CONFIRMATION_REQUIRED",
        `Order total ₹${total} requires explicit extra confirmation`,
        {
          total,
          reasons,
          confirmation_id: input.confirmationId,
        },
      );
    }

    // Conditional atomic claim prevents double-ordering under concurrency.
    const [claimed] = await tx
      .update(schema.confirmations)
      .set({ usedAt: now })
      .where(
        and(
          eq(schema.confirmations.id, input.confirmationId),
          eq(schema.confirmations.userId, userId),
          isNull(schema.confirmations.usedAt),
        ),
      )
      .returning();

    if (!claimed) {
      throw new GuardrailError(
        409,
        "CONFIRMATION_USED",
        "Confirmation has already been used",
        { confirmation_id: input.confirmationId },
      );
    }

    const order = await createOrderFromCartInTx(tx, userId, profile, {
      placedAt: now,
      orderSpeed: options.orderSpeed,
    });

    return orderViewSchema.parse(order);
  });
}
