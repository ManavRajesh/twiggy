import { randomUUID } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { schema, type TwiggyDb } from "../../db";
import { AppError } from "../domain/errors";
import { assertNoAllergenConflict } from "../guardrails/allergens";
import { assertDishAllowedForDiet } from "../guardrails/diet";
import { GuardrailError } from "../guardrails/errors";
import { presentUntrustedText } from "../guardrails/untrusted";
import { getProfile, type UserProfile } from "../profile/service";
import { computeCartEtaMinutes, computeTravelMinutes } from "./eta";
import { canCancelInStatus, computeOrderLifecycle } from "./lifecycle";
import {
  orderEventSchema,
  orderListResponseSchema,
  orderViewSchema,
  type OrderEvent,
  type OrderListResponse,
  type OrderView,
} from "./schemas";

export interface OrderQueryOptions {
  now?: Date;
  orderSpeed?: number;
}

export interface CreateOrderOptions {
  placedAt?: Date;
  orderSpeed?: number;
}

function buildOrderView(
  order: typeof schema.orders.$inferSelect,
  restaurant: { id: string; name: string; cuisine: string; city: string },
  items: Array<typeof schema.orderItems.$inferSelect>,
  options: OrderQueryOptions = {},
): OrderView {
  const lifecycle = computeOrderLifecycle({
    storedStatus: order.status,
    placedAt: order.placedAt,
    now: options.now,
    orderSpeed: options.orderSpeed,
  });

  const safeRestName = presentUntrustedText(restaurant.name, {
    id: restaurant.id,
    cuisine: restaurant.cuisine,
    city: restaurant.city,
    fallbackText: `${restaurant.cuisine} restaurant in ${restaurant.city}.`,
  });

  return orderViewSchema.parse({
    id: order.id,
    user_id: order.userId,
    restaurant_id: order.restaurantId,
    restaurant_name: safeRestName.text,
    restaurant_flagged: safeRestName.flagged,
    status: lifecycle.status,
    total: order.total,
    delivery_address: order.deliveryAddress,
    eta_minutes: order.etaMinutes,
    remaining_eta_minutes: lifecycle.remaining_eta_minutes,
    remaining_seconds: lifecycle.remaining_seconds,
    order_speed: lifecycle.order_speed,
    placed_at: order.placedAt.toISOString(),
    stage_timestamps: lifecycle.stage_timestamps,
    next_transition_at: lifecycle.next_transition_at,
    items: items.map((item) => {
      const safeDishName = presentUntrustedText(item.name, {
        id: item.dishId,
        fallbackText: item.dishId,
      });
      return {
        dish_id: item.dishId,
        name: safeDishName.text,
        price: item.price,
        qty: item.qty,
        line_total: item.price * item.qty,
      };
    }),
  });
}

export function toOrderEvent(order: OrderView): OrderEvent {
  return orderEventSchema.parse({
    order_id: order.id,
    status: order.status,
    eta_minutes: order.eta_minutes,
    remaining_eta_minutes: order.remaining_eta_minutes,
    remaining_seconds: order.remaining_seconds,
    stage_timestamps: order.stage_timestamps,
    next_transition_at: order.next_transition_at,
  });
}

/**
 * INTERNAL: Transaction-scoped order snapshot creation shared by placeOrder.
 */
export async function createOrderFromCartInTx(
  tx: TwiggyDb,
  userId: string,
  profile: UserProfile,
  options: CreateOrderOptions = {},
): Promise<OrderView> {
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
  const mismatch = rows.find((r) => r.restaurant.id !== restaurant.id);
  if (mismatch) {
    throw new GuardrailError(
      409,
      "CART_RESTAURANT_MISMATCH",
      "Cart contains items from multiple restaurants",
    );
  }

  // Re-check restaurant availability at order creation time.
  if (!restaurant.isOpen) {
    throw new GuardrailError(
      409,
      "RESTAURANT_CLOSED",
      `Restaurant "${restaurant.id}" is currently closed`,
      { restaurant_id: restaurant.id },
    );
  }

  // Re-validate diet and allergen guardrails against current profile.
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
  const placedAt = options.placedAt ?? new Date();
  const orderId = `ORD_${randomUUID()}`;

  const [orderRow] = await tx
    .insert(schema.orders)
    .values({
      id: orderId,
      userId,
      restaurantId: restaurant.id,
      status: "PLACED",
      total,
      deliveryAddress: profile.address,
      etaMinutes,
      placedAt,
    })
    .returning();

  const itemRows = await tx
    .insert(schema.orderItems)
    .values(
      rows.map((r) => ({
        orderId,
        dishId: r.dish.id,
        name: r.dish.name,
        price: r.dish.price,
        qty: r.qty,
      })),
    )
    .returning();

  await tx
    .update(schema.carts)
    .set({ status: "ordered", updatedAt: new Date() })
    .where(eq(schema.carts.id, cart.id));

  return buildOrderView(orderRow!, restaurant, itemRows, {
    now: options.placedAt,
    orderSpeed: options.orderSpeed,
  });
}

/**
 * INTERNAL: Creates an order snapshot from the caller's active cart.
 * Do NOT expose directly on a public REST route; use confirmations.placeOrder.
 */
export async function createOrderFromCart(
  db: TwiggyDb,
  userId: string,
  options: CreateOrderOptions = {},
): Promise<OrderView> {
  const profile = await getProfile(db, userId);
  return db.transaction((tx) =>
    createOrderFromCartInTx(tx, userId, profile, options),
  );
}

export async function getOrder(
  db: TwiggyDb,
  userId: string,
  orderId: string,
  options: OrderQueryOptions = {},
): Promise<OrderView> {
  const [row] = await db
    .select({
      order: schema.orders,
      restaurant: {
        id: schema.restaurants.id,
        name: schema.restaurants.name,
        cuisine: schema.restaurants.cuisine,
        city: schema.restaurants.city,
      },
    })
    .from(schema.orders)
    .innerJoin(
      schema.restaurants,
      eq(schema.orders.restaurantId, schema.restaurants.id),
    )
    .where(and(eq(schema.orders.id, orderId), eq(schema.orders.userId, userId)))
    .limit(1);

  if (!row) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  const items = await db
    .select()
    .from(schema.orderItems)
    .where(eq(schema.orderItems.orderId, row.order.id))
    .orderBy(asc(schema.orderItems.dishId));

  return buildOrderView(row.order, row.restaurant, items, options);
}

export async function listOrders(
  db: TwiggyDb,
  userId: string,
  options: OrderQueryOptions = {},
): Promise<OrderListResponse> {
  const orderRows = await db
    .select({
      order: schema.orders,
      restaurant: {
        id: schema.restaurants.id,
        name: schema.restaurants.name,
        cuisine: schema.restaurants.cuisine,
        city: schema.restaurants.city,
      },
    })
    .from(schema.orders)
    .innerJoin(
      schema.restaurants,
      eq(schema.orders.restaurantId, schema.restaurants.id),
    )
    .where(eq(schema.orders.userId, userId))
    .orderBy(desc(schema.orders.placedAt), desc(schema.orders.id));

  const views: OrderView[] = [];
  for (const row of orderRows) {
    const items = await db
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, row.order.id))
      .orderBy(asc(schema.orderItems.dishId));
    views.push(buildOrderView(row.order, row.restaurant, items, options));
  }

  return orderListResponseSchema.parse({ orders: views });
}

export async function cancelOrder(
  db: TwiggyDb,
  userId: string,
  orderId: string,
  options: OrderQueryOptions = {},
): Promise<OrderView> {
  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        order: schema.orders,
        restaurant: {
          id: schema.restaurants.id,
          name: schema.restaurants.name,
          cuisine: schema.restaurants.cuisine,
          city: schema.restaurants.city,
        },
      })
      .from(schema.orders)
      .innerJoin(
        schema.restaurants,
        eq(schema.orders.restaurantId, schema.restaurants.id),
      )
      .where(
        and(eq(schema.orders.id, orderId), eq(schema.orders.userId, userId)),
      )
      .limit(1);

    if (!row) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
    }

    const lifecycle = computeOrderLifecycle({
      storedStatus: row.order.status,
      placedAt: row.order.placedAt,
      now: options.now,
      orderSpeed: options.orderSpeed,
    });

    if (!canCancelInStatus(lifecycle.status)) {
      throw new AppError(
        409,
        "CANNOT_CANCEL",
        `Order cannot be cancelled while in status ${lifecycle.status}`,
        { current_status: lifecycle.status },
      );
    }

    const [updated] = await tx
      .update(schema.orders)
      .set({ status: "CANCELLED" })
      .where(
        and(eq(schema.orders.id, orderId), eq(schema.orders.userId, userId)),
      )
      .returning();

    const items = await tx
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, orderId))
      .orderBy(asc(schema.orderItems.dishId));

    return {
      order: updated!,
      restaurant: row.restaurant,
      items,
    };
  });

  return buildOrderView(result.order, result.restaurant, result.items, options);
}
