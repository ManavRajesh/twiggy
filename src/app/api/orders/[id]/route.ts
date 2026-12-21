import { NextResponse } from "next/server";
import { requireUser } from "@/core/auth/service";
import { cancelOrder, getOrder } from "@/core/commerce/orders";
import { orderViewSchema } from "@/core/commerce/schemas";
import { getDb } from "@/db";
import { handleRouteError } from "../../_lib/http";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const { id } = await context.params;
    const order = await getOrder(db, user.id, id);
    return NextResponse.json(orderViewSchema.parse(order), { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const { id } = await context.params;
    const order = await cancelOrder(db, user.id, id);
    return NextResponse.json(orderViewSchema.parse(order), { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}
