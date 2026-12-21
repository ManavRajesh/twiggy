import { NextResponse } from "next/server";
import { requireUser } from "@/core/auth/service";
import {
  addItem,
  clearCart,
  getCart,
  removeItem,
  setQty,
} from "@/core/commerce/cart";
import {
  addCartItemSchema,
  cartViewSchema,
  removeCartItemSchema,
  setCartItemQtySchema,
} from "@/core/commerce/schemas";
import { AppError } from "@/core/domain/errors";
import { getDb } from "@/db";
import { handleRouteError, readJsonBody } from "../_lib/http";

export async function GET(request: Request) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const cart = await getCart(db, user.id);
    return NextResponse.json(cartViewSchema.parse(cart), { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: Request) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const body = await readJsonBody(request);
    const input = addCartItemSchema.parse(body);
    const cart = await addItem(db, user.id, input);
    return NextResponse.json(cartViewSchema.parse(cart), { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const body = await readJsonBody(request);
    const input = setCartItemQtySchema.parse(body);
    const cart = await setQty(db, user.id, input);
    return NextResponse.json(cartViewSchema.parse(cart), { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const url = new URL(request.url);
    const queryDishId = url.searchParams.get("dishId");

    if (queryDishId !== null) {
      const input = removeCartItemSchema.parse({ dishId: queryDishId });
      const cart = await removeItem(db, user.id, input);
      return NextResponse.json(cartViewSchema.parse(cart), { status: 200 });
    }

    const rawText = await request.text();
    if (rawText.trim().length > 0) {
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        throw new AppError(400, "INVALID_JSON", "Request body must be valid JSON");
      }
      const input = removeCartItemSchema.parse(parsedBody);
      const cart = await removeItem(db, user.id, input);
      return NextResponse.json(cartViewSchema.parse(cart), { status: 200 });
    }

    const cart = await clearCart(db, user.id);
    return NextResponse.json(cartViewSchema.parse(cart), { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}
