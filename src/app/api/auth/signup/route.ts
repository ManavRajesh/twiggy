import { NextResponse } from "next/server";
import {
  buildSessionCookieHeader,
  signupSchema,
  signupUser,
} from "@/core/auth/service";
import { getDb } from "@/db";
import { handleRouteError, readJsonBody } from "../../_lib/http";

export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const input = signupSchema.parse(body);
    const { user, sessionToken } = await signupUser(getDb(), input);

    const response = NextResponse.json({ user }, { status: 201 });
    response.headers.set("Set-Cookie", buildSessionCookieHeader(sessionToken));
    return response;
  } catch (error) {
    return handleRouteError(error);
  }
}
