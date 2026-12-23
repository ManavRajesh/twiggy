import { NextResponse } from "next/server";
import {
  assertEvalUserCapacity,
  checkEvalTokenRateLimit,
  createEvalUserWithToken,
  evalTokenRequestSchema,
} from "@/core/eval/token";
import { AppError } from "@/core/domain/errors";
import { getDb } from "@/db";
import { handleRouteError, readJsonBody } from "../../_lib/http";
import { corsPreflight, withCors } from "../../_lib/cors";

const CORS_METHODS = "POST, OPTIONS";

export async function POST(request: Request) {
  let response: Response;
  try {
    const body = await readJsonBody(request);
    const input = evalTokenRequestSchema.parse(body);
    const clientIp =
      request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ||
      request.headers.get("x-real-ip")?.trim() ||
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "unknown";
    if (!checkEvalTokenRateLimit(clientIp)) {
      throw new AppError(
        429,
        "EVAL_TOKEN_RATE_LIMIT",
        "Too many eval token requests. Try again in about an hour.",
      );
    }

    const db = getDb();
    await assertEvalUserCapacity(db);
    const { token } = await createEvalUserWithToken(db, input);
    response = NextResponse.json({ token }, { status: 201 });
  } catch (error) {
    response = handleRouteError(error);
  }
  return withCors(response, CORS_METHODS);
}

export async function OPTIONS(): Promise<Response> {
  return corsPreflight(CORS_METHODS);
}
