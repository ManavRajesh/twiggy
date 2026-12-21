import { NextResponse } from "next/server";
import {
  createEvalUserWithToken,
  evalTokenRequestSchema,
} from "@/core/eval/token";
import { getDb } from "@/db";
import { handleRouteError, readJsonBody } from "../../_lib/http";

export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const input = evalTokenRequestSchema.parse(body);
    const { token } = await createEvalUserWithToken(getDb(), input);
    return NextResponse.json({ token }, { status: 201 });
  } catch (error) {
    return handleRouteError(error);
  }
}
