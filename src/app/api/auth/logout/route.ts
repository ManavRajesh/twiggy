import { NextResponse } from "next/server";
import {
  buildClearSessionCookieHeader,
  extractSessionToken,
  logoutSession,
} from "@/core/auth/service";
import { getDb } from "@/db";
import { handleRouteError } from "../../_lib/http";

export async function POST(request: Request) {
  try {
    const sessionToken = extractSessionToken(request);
    await logoutSession(getDb(), sessionToken);

    const response = NextResponse.json({ ok: true }, { status: 200 });
    response.headers.set("Set-Cookie", buildClearSessionCookieHeader());
    return response;
  } catch (error) {
    return handleRouteError(error);
  }
}
