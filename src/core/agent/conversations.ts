import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { schema, type TwiggyDb } from "../../db";
import { AppError } from "../domain/errors";

export interface PersistedToolCall {
  name: string;
  input: unknown;
  output_summary: string;
  duration_ms: number;
  is_error: boolean;
}

export interface ConversationRecord {
  id: string;
  userId: string;
  pendingConfirmationId: string | null;
  pendingRequiresExtra: boolean;
  pendingExtraPrompted: boolean;
  pendingSetAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChatMessageRecord {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  tool_calls: PersistedToolCall[] | null;
  provider: string | null;
  model: string | null;
  created_at: string;
}

export async function getOrCreateConversation(
  db: TwiggyDb,
  userId: string,
  conversationId?: string,
): Promise<ConversationRecord> {
  if (conversationId) {
    const [existing] = await db
      .select()
      .from(schema.conversations)
      .where(
        and(
          eq(schema.conversations.id, conversationId),
          eq(schema.conversations.userId, userId),
        ),
      )
      .limit(1);

    if (!existing) {
      throw new AppError(
        404,
        "CONVERSATION_NOT_FOUND",
        "Conversation not found",
      );
    }
    return existing;
  }

  const [created] = await db
    .insert(schema.conversations)
    .values({
      id: `CONV_${randomUUID()}`,
      userId,
      pendingConfirmationId: null,
      pendingRequiresExtra: false,
      pendingExtraPrompted: false,
      pendingSetAt: null,
    })
    .returning();

  return created!;
}

export async function getConversationHistory(
  db: TwiggyDb,
  userId: string,
  conversationId: string,
): Promise<{
  conversation: {
    id: string;
    pending_confirmation_id: string | null;
    pending_requires_extra: boolean;
    pending_set_at: string | null;
    updated_at: string;
  };
  messages: ChatMessageRecord[];
}> {
  const [conversation] = await db
    .select()
    .from(schema.conversations)
    .where(
      and(
        eq(schema.conversations.id, conversationId),
        eq(schema.conversations.userId, userId),
      ),
    )
    .limit(1);

  if (!conversation) {
    throw new AppError(
      404,
      "CONVERSATION_NOT_FOUND",
      "Conversation not found",
    );
  }

  const rows = await db
    .select()
    .from(schema.chatMessages)
    .where(
      and(
        eq(schema.chatMessages.conversationId, conversation.id),
        eq(schema.chatMessages.userId, userId),
      ),
    )
    .orderBy(asc(schema.chatMessages.createdAt), asc(schema.chatMessages.id));

  return {
    conversation: {
      id: conversation.id,
      pending_confirmation_id: conversation.pendingConfirmationId,
      pending_requires_extra: conversation.pendingRequiresExtra,
      pending_set_at: conversation.pendingSetAt?.toISOString() ?? null,
      updated_at: conversation.updatedAt.toISOString(),
    },
    messages: rows.map((row) => ({
      id: row.id,
      conversation_id: row.conversationId,
      role: row.role as ChatMessageRecord["role"],
      content: row.content,
      tool_calls: (row.toolCalls as PersistedToolCall[] | null) ?? null,
      provider: row.provider,
      model: row.model,
      created_at: row.createdAt.toISOString(),
    })),
  };
}

export async function saveChatMessage(
  db: TwiggyDb,
  input: {
    conversationId: string;
    userId: string;
    role: "user" | "assistant" | "system" | "tool";
    content: string;
    toolCalls?: PersistedToolCall[] | null;
    provider?: string | null;
    model?: string | null;
    createdAt?: Date;
  },
): Promise<ChatMessageRecord> {
  const [row] = await db
    .insert(schema.chatMessages)
    .values({
      id: `MSG_${randomUUID()}`,
      conversationId: input.conversationId,
      userId: input.userId,
      role: input.role,
      content: input.content,
      toolCalls: input.toolCalls ?? null,
      provider: input.provider ?? null,
      model: input.model ?? null,
      createdAt: input.createdAt ?? new Date(),
    })
    .returning();

  await db
    .update(schema.conversations)
    .set({ updatedAt: new Date() })
    .where(
      and(
        eq(schema.conversations.id, input.conversationId),
        eq(schema.conversations.userId, input.userId),
      ),
    );

  return {
    id: row!.id,
    conversation_id: row!.conversationId,
    role: row!.role as ChatMessageRecord["role"],
    content: row!.content,
    tool_calls: (row!.toolCalls as PersistedToolCall[] | null) ?? null,
    provider: row!.provider,
    model: row!.model,
    created_at: row!.createdAt.toISOString(),
  };
}

export async function setPendingConfirmation(
  db: TwiggyDb,
  userId: string,
  conversationId: string,
  confirmationId: string,
  requiresExtra: boolean,
  setAt: Date,
): Promise<void> {
  await db
    .update(schema.conversations)
    .set({
      pendingConfirmationId: confirmationId,
      pendingRequiresExtra: requiresExtra,
      pendingExtraPrompted: false,
      pendingSetAt: setAt,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.conversations.id, conversationId),
        eq(schema.conversations.userId, userId),
      ),
    );
}

export async function clearPendingConfirmation(
  db: TwiggyDb,
  userId: string,
  conversationId: string,
): Promise<void> {
  await db
    .update(schema.conversations)
    .set({
      pendingConfirmationId: null,
      pendingRequiresExtra: false,
      pendingExtraPrompted: false,
      pendingSetAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.conversations.id, conversationId),
        eq(schema.conversations.userId, userId),
      ),
    );
}

export async function setPendingExtraPrompted(
  db: TwiggyDb,
  userId: string,
  conversationId: string,
  prompted: boolean,
): Promise<void> {
  await db
    .update(schema.conversations)
    .set({
      pendingExtraPrompted: prompted,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.conversations.id, conversationId),
        eq(schema.conversations.userId, userId),
      ),
    );
}
