import { NextResponse } from "next/server";
import { requireUser } from "@/core/auth/service";
import { listOrders } from "@/core/commerce/orders";
import { orderListResponseSchema } from "@/core/commerce/schemas";
import { getDb } from "@/db";
import { handleRouteError } from "../_lib/http";

// Intentionally read-only: order creation (createOrderFromCart) is internal
// and will only be exposed through the confirmation flow in Step 4.
export async function GET(request: Request) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const result = await listOrders(db, user.id);
    return NextResponse.json(orderListResponseSchema.parse(result), {
      status: 200,
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
