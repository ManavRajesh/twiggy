import { and, eq } from "drizzle-orm";
import { schema, type TwiggyDb } from "../../db";

export interface ScopedOrder {
  id: string;
  user_id: string;
  restaurant_id: string;
  status: string;
  total: number;
  delivery_address: string;
  placed_at: Date;
  items: Array<{
    dish_id: string;
    name: string;
    price: number;
    qty: number;
  }>;
}

export async function getOrderByIdForUser(
  db: TwiggyDb,
  userId: string,
  orderId: string,
): Promise<ScopedOrder | null> {
  const [order] = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.id, orderId), eq(schema.orders.userId, userId)))
    .limit(1);

  if (!order) {
    return null;
  }

  const items = await db
    .select({
      dish_id: schema.orderItems.dishId,
      name: schema.orderItems.name,
      price: schema.orderItems.price,
      qty: schema.orderItems.qty,
    })
    .from(schema.orderItems)
    .where(eq(schema.orderItems.orderId, order.id));

  return {
    id: order.id,
    user_id: order.userId,
    restaurant_id: order.restaurantId,
    status: order.status,
    total: order.total,
    delivery_address: order.deliveryAddress,
    placed_at: order.placedAt,
    items,
  };
}

export async function updateOrderStatusForUser(
  db: TwiggyDb,
  userId: string,
  orderId: string,
  status: string,
): Promise<boolean> {
  const updated = await db
    .update(schema.orders)
    .set({ status })
    .where(and(eq(schema.orders.id, orderId), eq(schema.orders.userId, userId)))
    .returning({ id: schema.orders.id });

  return updated.length > 0;
}
