import { NextResponse } from "next/server";
import { requireUser } from "@/core/auth/service";
import { searchRestaurants } from "@/core/commerce/catalog";
import {
  searchFiltersSchema,
  searchResponseSchema,
} from "@/core/commerce/schemas";
import { getDb } from "@/db";
import { handleRouteError } from "../_lib/http";
import { parseSearchQueryParams } from "../_lib/query";

export async function GET(request: Request) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const url = new URL(request.url);
    const filters = searchFiltersSchema.parse(
      parseSearchQueryParams(url.searchParams),
    );
    const result = await searchRestaurants(db, user.id, filters);
    return NextResponse.json(searchResponseSchema.parse(result), {
      status: 200,
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
