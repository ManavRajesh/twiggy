import { NextResponse } from "next/server";
import { requireUser } from "@/core/auth/service";
import {
  getProfile,
  profileUpdateSchema,
  updateProfile,
} from "@/core/profile/service";
import { getDb } from "@/db";
import { handleRouteError, readJsonBody } from "../_lib/http";

export async function GET(request: Request) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const profile = await getProfile(db, user.id);
    return NextResponse.json({ profile }, { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(request: Request) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const body = await readJsonBody(request);
    const input = profileUpdateSchema.parse(body);
    const profile = await updateProfile(db, user.id, input);
    return NextResponse.json({ profile }, { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}
