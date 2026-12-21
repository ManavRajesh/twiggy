import { NextResponse } from "next/server";
import {
  extractSessionToken,
  getUserFromBearerOrSession,
} from "@/core/auth/service";
import { getConversationHistory } from "@/core/agent/conversations";
import { AppError } from "@/core/domain/errors";
import { getDb } from "@/db";
import { handleRouteError } from "../../_lib/http";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ conversationId: string }> },
) {
  try {
    const sessionToken = extractSessionToken(request);
    if (!sessionToken || request.headers.get("authorization") !== null) {
      throw new AppError(401, "UNAUTHORIZED", "Session cookie required");
    }
    const db = getDb();
    const user = await getUserFromBearerOrSession(request, db);
    if (!user || user.authType !== "session") {
      throw new AppError(401, "UNAUTHORIZED", "Valid session cookie required");
    }

    const { conversationId } = await context.params;
    const history = await getConversationHistory(db, user.id, conversationId);
    return NextResponse.json(history, { status: 200 });
  } catch (error) {
    return handleRouteError(error);
  }
}
