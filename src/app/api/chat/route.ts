import { createUIMessageStreamResponse } from "ai";
import { eq } from "drizzle-orm";
import {
  extractSessionToken,
  getUserFromBearerOrSession,
} from "@/core/auth/service";
import { chatRequestSchema, runGenieTurn } from "@/core/agent/genie";
import { AppError } from "@/core/domain/errors";
import { getDb, schema } from "@/db";
import { handleRouteError, readJsonBody } from "../_lib/http";

export const dynamic = "force-dynamic";

async function requireSessionCookieUser(request: Request) {
  const sessionToken = extractSessionToken(request);
  if (!sessionToken || request.headers.get("authorization") !== null) {
    throw new AppError(401, "UNAUTHORIZED", "Session cookie required");
  }
  const db = getDb();
  const user = await getUserFromBearerOrSession(request, db);
  if (!user || user.authType !== "session") {
    throw new AppError(401, "UNAUTHORIZED", "Valid session cookie required");
  }
  // Ensure profile exists cleanly before streaming
  const [profile] = await db
    .select({ userId: schema.profiles.userId })
    .from(schema.profiles)
    .where(eq(schema.profiles.userId, user.id))
    .limit(1);
  if (!profile) {
    throw new AppError(404, "PROFILE_NOT_FOUND", "Profile not found");
  }
  return { db, user };
}

export async function POST(request: Request) {
  try {
    const { db, user } = await requireSessionCookieUser(request);
    const body = await readJsonBody(request);
    const input = chatRequestSchema.parse(body);

    const turn = await runGenieTurn({
      db,
      userId: user.id,
      conversationId: input.conversationId,
      message: input.message,
    });

    return createUIMessageStreamResponse({
      stream: turn.stream,
      headers: {
        "X-Conversation-Id": turn.conversationId,
      },
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "LLM_CONFIG_ERROR") {
      return handleRouteError(
        new AppError(
          503,
          "LLM_UNAVAILABLE",
          "LLM unavailable right now.",
        ),
      );
    }
    return handleRouteError(error);
  }
}
