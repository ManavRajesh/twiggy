import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { schema, type TwiggyDb } from "../../db";
import type { Allergen } from "../data/schemas";
import { AppError } from "../domain/errors";
import { assertNoAllergenConflict } from "../guardrails/allergens";
import { assertDishAllowedForDiet } from "../guardrails/diet";
import { GuardrailError } from "../guardrails/errors";
import { presentUntrustedText } from "../guardrails/untrusted";
import { getProfile } from "../profile/service";
import { computeCartEtaMinutes, computeTravelMinutes } from "./eta";
import {
  addCartItemSchema,
  cartViewSchema,
  removeCartItemSchema,
  setCartItemQtySchema,
  type CartView,
} from "./schemas";

export const MAX_CART_ITEM_QTY = 20;

async function findActiveCart(db: TwiggyDb, userId: string) {
  const [cart] = await db
    .select()
    .from(schema.carts)
    .where(
      and(eq(schema.carts.userId, userId), eq(schema.carts.status, "active")),
    )
    .limit(1);
  return cart ?? null;
}

async function invalidateConfirmationsInTx(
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

export async function getCart(db: TwiggyDb, userId: string): Promise<CartView> {
  const profile = await getProfile(db, userId);
  const cart = await findActiveCart(db, userId);

  if (!cart) {
    return cartViewSchema.parse({
      cart_id: null,
      restaurant: null,
      items: [],
      subtotal: 0,
      travel_minutes: 0,
      eta_minutes: 0,
    });
  }

  const rows = await db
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
    return cartViewSchema.parse({
      cart_id: cart.id,
      restaurant: null,
      items: [],
      subtotal: 0,
      travel_minutes: 0,
      eta_minutes: 0,
    });
  }

  const restaurant = rows[0]!.restaurant;
  const travelMinutes = computeTravelMinutes(
    { lat: profile.lat, lng: profile.lng },
    { lat: restaurant.lat, lng: restaurant.lng },
  );

  const items = rows.map((row) => {
    const safeDishName = presentUntrustedText(row.dish.name, {
      id: row.dish.id,
      fallbackText: row.dish.id,
    });
    return {
      dish_id: row.dish.id,
      name: safeDishName.text,
      veg_type: row.dish.vegType,
      jain_friendly: row.dish.jainFriendly,
      spice_level: row.dish.spiceLevel,
      allergens: row.dish.allergens as Allergen[],
      unit_price: row.dish.price,
      qty: row.qty,
      prep_minutes: row.dish.prepMinutes,
      line_total: row.dish.price * row.qty,
    };
  });

  const subtotal = items.reduce((sum, item) => sum + item.line_total, 0);
  const etaMinutes = computeCartEtaMinutes(
    rows.map((r) => ({ prepMinutes: r.dish.prepMinutes })),
    travelMinutes,
  );
  const safeRestName = presentUntrustedText(restaurant.name, {
    id: restaurant.id,
    cuisine: restaurant.cuisine,
    city: restaurant.city,
    fallbackText: `${restaurant.cuisine} restaurant in ${restaurant.city}.`,
  });

  return cartViewSchema.parse({
    cart_id: cart.id,
    restaurant: {
      id: restaurant.id,
      name: safeRestName.text,
      city: restaurant.city,
      is_open: restaurant.isOpen,
      flagged: safeRestName.flagged,
    },
    items,
    subtotal,
    travel_minutes: travelMinutes,
    eta_minutes: etaMinutes,
  });
}

export async function addItem(
  db: TwiggyDb,
  userId: string,
  rawInput: { dishId: string; qty: number },
): Promise<CartView> {
  const input = addCartItemSchema.parse(rawInput);
  const profile = await getProfile(db, userId);

  await db.transaction(async (tx) => {
    const [target] = await tx
      .select({
        dish: schema.dishes,
        restaurant: schema.restaurants,
      })
      .from(schema.dishes)
      .innerJoin(
        schema.restaurants,
        eq(schema.dishes.restaurantId, schema.restaurants.id),
      )
      .where(eq(schema.dishes.id, input.dishId))
      .limit(1);

    if (!target) {
      throw new AppError(404, "DISH_NOT_FOUND", `Dish "${input.dishId}" not found`);
    }

    if (!target.restaurant.isOpen) {
      throw new GuardrailError(
        409,
        "RESTAURANT_CLOSED",
        `Restaurant "${target.restaurant.id}" is currently closed`,
        { restaurant_id: target.restaurant.id },
      );
    }

    // Enforce diet and allergen guardrails inside core addItem.
    assertDishAllowedForDiet(profile.diet, {
      id: target.dish.id,
      name: target.dish.name,
      veg_type: target.dish.vegType,
      jain_friendly: target.dish.jainFriendly,
    });
    assertNoAllergenConflict(profile.allergens, {
      id: target.dish.id,
      allergens: target.dish.allergens,
    });

    let cart = await findActiveCart(tx, userId);
    if (!cart) {
      const [created] = await tx
        .insert(schema.carts)
        .values({
          id: `CART_${randomUUID()}`,
          userId,
          status: "active",
        })
        .returning();
      cart = created!;
    }

    const existingItems = await tx
      .select({
        dishId: schema.cartItems.dishId,
        qty: schema.cartItems.qty,
        restaurantId: schema.dishes.restaurantId,
      })
      .from(schema.cartItems)
      .innerJoin(schema.dishes, eq(schema.cartItems.dishId, schema.dishes.id))
      .where(eq(schema.cartItems.cartId, cart.id));

    const otherRestaurant = existingItems.find(
      (item) => item.restaurantId !== target.restaurant.id,
    );
    if (otherRestaurant) {
      throw new GuardrailError(
        409,
        "CART_RESTAURANT_MISMATCH",
        "Cart already contains items from another restaurant. Clear your cart first.",
        {
          current_restaurant_id: otherRestaurant.restaurantId,
          requested_restaurant_id: target.restaurant.id,
        },
      );
    }

    const existingLine = existingItems.find(
      (item) => item.dishId === target.dish.id,
    );
    if (existingLine) {
      const nextQty = existingLine.qty + input.qty;
      if (nextQty > MAX_CART_ITEM_QTY) {
        throw new AppError(
          400,
          "QTY_LIMIT_EXCEEDED",
          `Quantity per item cannot exceed ${MAX_CART_ITEM_QTY}`,
        );
      }
      await tx
        .update(schema.cartItems)
        .set({ qty: nextQty })
        .where(
          and(
            eq(schema.cartItems.cartId, cart.id),
            eq(schema.cartItems.dishId, target.dish.id),
          ),
        );
    } else {
      await tx.insert(schema.cartItems).values({
        cartId: cart.id,
        dishId: target.dish.id,
        qty: input.qty,
      });
    }

    await tx
      .update(schema.carts)
      .set({ updatedAt: new Date() })
      .where(eq(schema.carts.id, cart.id));

    await invalidateConfirmationsInTx(tx, userId);
  });

  return getCart(db, userId);
}

export async function setQty(
  db: TwiggyDb,
  userId: string,
  rawInput: { dishId: string; qty: number },
): Promise<CartView> {
  const input = setCartItemQtySchema.parse(rawInput);

  await db.transaction(async (tx) => {
    const cart = await findActiveCart(tx, userId);
    if (!cart) {
      throw new AppError(404, "CART_ITEM_NOT_FOUND", "Item not found in cart");
    }

    const updated = await tx
      .update(schema.cartItems)
      .set({ qty: input.qty })
      .where(
        and(
          eq(schema.cartItems.cartId, cart.id),
          eq(schema.cartItems.dishId, input.dishId),
        ),
      )
      .returning({ dishId: schema.cartItems.dishId });

    if (updated.length === 0) {
      throw new AppError(404, "CART_ITEM_NOT_FOUND", "Item not found in cart");
    }

    await tx
      .update(schema.carts)
      .set({ updatedAt: new Date() })
      .where(eq(schema.carts.id, cart.id));

    await invalidateConfirmationsInTx(tx, userId);
  });

  return getCart(db, userId);
}

export async function removeItem(
  db: TwiggyDb,
  userId: string,
  rawInput: { dishId: string },
): Promise<CartView> {
  const input = removeCartItemSchema.parse(rawInput);

  await db.transaction(async (tx) => {
    const cart = await findActiveCart(tx, userId);
    if (!cart) {
      throw new AppError(404, "CART_ITEM_NOT_FOUND", "Item not found in cart");
    }

    const deleted = await tx
      .delete(schema.cartItems)
      .where(
        and(
          eq(schema.cartItems.cartId, cart.id),
          eq(schema.cartItems.dishId, input.dishId),
        ),
      )
      .returning({ dishId: schema.cartItems.dishId });

    if (deleted.length === 0) {
      throw new AppError(404, "CART_ITEM_NOT_FOUND", "Item not found in cart");
    }

    await tx
      .update(schema.carts)
      .set({ updatedAt: new Date() })
      .where(eq(schema.carts.id, cart.id));

    await invalidateConfirmationsInTx(tx, userId);
  });

  return getCart(db, userId);
}

export async function updateCartItem(
  db: TwiggyDb,
  userId: string,
  rawInput: { dishId: string; qty: number },
): Promise<CartView> {
  if (!Number.isInteger(rawInput.qty) || rawInput.qty < 0 || rawInput.qty > MAX_CART_ITEM_QTY) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      `Quantity must be an integer between 0 and ${MAX_CART_ITEM_QTY}`,
    );
  }

  if (rawInput.qty === 0) {
    return removeItem(db, userId, { dishId: rawInput.dishId });
  }

  const input = setCartItemQtySchema.parse(rawInput);
  const profile = await getProfile(db, userId);

  await db.transaction(async (tx) => {
    const cart = await findActiveCart(tx, userId);
    if (!cart) {
      throw new AppError(404, "CART_ITEM_NOT_FOUND", "Item not found in cart");
    }

    const [target] = await tx
      .select({
        dish: schema.dishes,
        restaurant: schema.restaurants,
      })
      .from(schema.dishes)
      .innerJoin(
        schema.restaurants,
        eq(schema.dishes.restaurantId, schema.restaurants.id),
      )
      .where(eq(schema.dishes.id, input.dishId))
      .limit(1);

    if (!target) {
      throw new AppError(404, "DISH_NOT_FOUND", `Dish "${input.dishId}" not found`);
    }

    if (!target.restaurant.isOpen) {
      throw new GuardrailError(
        409,
        "RESTAURANT_CLOSED",
        `Restaurant "${target.restaurant.id}" is currently closed`,
        { restaurant_id: target.restaurant.id },
      );
    }

    assertDishAllowedForDiet(profile.diet, {
      id: target.dish.id,
      name: target.dish.name,
      veg_type: target.dish.vegType,
      jain_friendly: target.dish.jainFriendly,
    });
    assertNoAllergenConflict(profile.allergens, {
      id: target.dish.id,
      allergens: target.dish.allergens,
    });

    const updated = await tx
      .update(schema.cartItems)
      .set({ qty: input.qty })
      .where(
        and(
          eq(schema.cartItems.cartId, cart.id),
          eq(schema.cartItems.dishId, input.dishId),
        ),
      )
      .returning({ dishId: schema.cartItems.dishId });

    if (updated.length === 0) {
      throw new AppError(404, "CART_ITEM_NOT_FOUND", "Item not found in cart");
    }

    await tx
      .update(schema.carts)
      .set({ updatedAt: new Date() })
      .where(eq(schema.carts.id, cart.id));

    await invalidateConfirmationsInTx(tx, userId);
  });

  return getCart(db, userId);
}

export async function clearCart(
  db: TwiggyDb,
  userId: string,
): Promise<CartView> {
  await db.transaction(async (tx) => {
    const cart = await findActiveCart(tx, userId);
    if (!cart) {
      return;
    }
    await tx
      .delete(schema.cartItems)
      .where(eq(schema.cartItems.cartId, cart.id));
    await tx
      .update(schema.carts)
      .set({ updatedAt: new Date() })
      .where(eq(schema.carts.id, cart.id));

    await invalidateConfirmationsInTx(tx, userId);
  });

  return getCart(db, userId);
}
