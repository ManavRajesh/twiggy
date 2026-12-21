import { and, eq } from "drizzle-orm";
import { schema, type TwiggyDb } from "../../db";

export interface ScopedCart {
  id: string;
  user_id: string;
  status: string;
  items: Array<{ dish_id: string; qty: number }>;
}

export async function getCartByIdForUser(
  db: TwiggyDb,
  userId: string,
  cartId: string,
): Promise<ScopedCart | null> {
  const [cart] = await db
    .select()
    .from(schema.carts)
    .where(and(eq(schema.carts.id, cartId), eq(schema.carts.userId, userId)))
    .limit(1);

  if (!cart) {
    return null;
  }

  const items = await db
    .select({
      dish_id: schema.cartItems.dishId,
      qty: schema.cartItems.qty,
    })
    .from(schema.cartItems)
    .where(eq(schema.cartItems.cartId, cart.id));

  return {
    id: cart.id,
    user_id: cart.userId,
    status: cart.status,
    items,
  };
}

export async function updateCartItemQtyForUser(
  db: TwiggyDb,
  userId: string,
  cartId: string,
  dishId: string,
  qty: number,
): Promise<boolean> {
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new Error("Quantity must be a positive integer");
  }

  const [cart] = await db
    .select({ id: schema.carts.id })
    .from(schema.carts)
    .where(
      and(
        eq(schema.carts.id, cartId),
        eq(schema.carts.userId, userId),
        eq(schema.carts.status, "active"),
      ),
    )
    .limit(1);

  if (!cart) {
    return false;
  }

  const updated = await db
    .update(schema.cartItems)
    .set({ qty })
    .where(
      and(
        eq(schema.cartItems.cartId, cart.id),
        eq(schema.cartItems.dishId, dishId),
      ),
    )
    .returning({ dishId: schema.cartItems.dishId });

  return updated.length > 0;
}
