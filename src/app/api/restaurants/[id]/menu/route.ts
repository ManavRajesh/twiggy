import { NextResponse } from "next/server";
import { requireUser } from "@/core/auth/service";
import { getMenu } from "@/core/commerce/catalog";
import {
  menuFiltersSchema,
  menuResponseSchema,
} from "@/core/commerce/schemas";
import { getDb } from "@/db";
import { handleRouteError } from "../../../_lib/http";
import { parseSearchQueryParams } from "../../../_lib/query";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const { id } = await context.params;
    const url = new URL(request.url);
    const filters = menuFiltersSchema.parse(
      parseSearchQueryParams(url.searchParams),
    );
    const result = await getMenu(db, user.id, id, filters);
    return NextResponse.json(menuResponseSchema.parse(result), { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}
