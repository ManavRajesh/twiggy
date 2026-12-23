import {
  createUIMessageStream,
  generateText,
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
  type UIMessageChunk,
} from "ai";
import { z } from "zod";
import type { TwiggyDb } from "../../db";
import { AppError } from "../domain/errors";
import { placeOrder } from "../guardrails/confirmations";
import { getProfile } from "../profile/service";
import {
  getGenieToolInputSchema,
  TWIGGY_TOOLS,
  mapToolError,
  runTwiggyTool,
  type TwiggyToolDefinition,
} from "../tools";
import {
  classifyAffirmative,
  isExtraConfirmationQuestion,
} from "./affirmative";
import {
  clearPendingConfirmation,
  getConversationHistory,
  getOrCreateConversation,
  saveChatMessage,
  setPendingConfirmation,
  setPendingExtraPrompted,
  type PersistedToolCall,
} from "./conversations";
import {
  assertOrderGateAllowed,
  isCartMutatingTool,
  type ConversationGateState,
} from "./gate";
import { buildGenieSystemPrompt } from "./prompt";
import {
  createLanguageModel,
  isRateLimitError,
  isQuotaOrServerError,
  resolveFallbackLlmConfig,
  resolveLlmConfig,
} from "./provider";
import { checkUserRateLimit, type RateLimitConfig } from "./rate-limit";

export const GENIE_MAX_STEPS = 6;

const CART_ACTION_TOOLS = new Set([
  "add_to_cart",
  "update_cart_item",
  "clear_cart",
  "preview_order",
  "cancel_order",
]);

function hasExplicitCartIntent(message: string): boolean {
  return /\b(?:add|put|include|remove|delete|clear|empty|update|change|increase|decrease|swap|replace|preview|order|buy|purchase|checkout|cancel)\b|\bget me\b|\bi(?:'ll| will) take\b|\bmake it (?:\d+|one|two|three|four)\b/i.test(
    message,
  );
}

function hasSearchAnchor(input: unknown): boolean {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return false;
  }
  const filters = input as Record<string, unknown>;
  return [
    "query",
    "cuisine",
    "veg",
    "jain",
    "maxPrice",
    "minRating",
    "maxEtaMinutes",
    "spice",
    "spiceMin",
    "spiceMax",
  ].some(
    (key) =>
      filters[key] !== undefined &&
      filters[key] !== null &&
      filters[key] !== "",
  );
}

export const chatRequestSchema = z
  .object({
    conversationId: z.string().trim().min(1).optional(),
    message: z.string().trim().min(1).max(2000),
  });

export type ChatRequestInput = z.infer<typeof chatRequestSchema>;

export interface RunGenieTurnOptions {
  db: TwiggyDb;
  userId: string;
  conversationId?: string;
  message: string;
  model?: LanguageModel;
  fallbackModel?: LanguageModel;
  providerName?: string;
  modelId?: string;
  fallbackProviderName?: string;
  fallbackModelId?: string;
  now?: Date;
  rateLimit?: RateLimitConfig | false;
  enableFastPath?: boolean;
}

export interface TokenUsageSummary {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface GenieTurnResult {
  conversationId: string;
  stream: ReadableStream<UIMessageChunk>;
  usedFastPath: boolean;
  completion: Promise<{
    assistantText: string;
    toolCalls: PersistedToolCall[];
    pendingConfirmationId: string | null;
    pendingRequiresExtra: boolean;
    usage: TokenUsageSummary;
    provider: string;
    model: string;
    fallbackUsed: boolean;
  }>;
}

function buildModelMessages(
  history: Array<{ role: string; content: string }>,
): ModelMessage[] {
  const messages: ModelMessage[] = [];
  for (const row of history) {
    if (row.role === "user") {
      messages.push({ role: "user", content: row.content });
    } else if (row.role === "assistant") {
      messages.push({ role: "assistant", content: row.content });
    }
  }
  return messages;
}

function summarizeOutput(envelope: {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}): string {
  const text = envelope.content[0]?.text ?? "";
  return text.length > 600 ? `${text.slice(0, 597)}...` : text;
}

function buildDeterministicFallbackReply(
  toolCalls: PersistedToolCall[],
): string {
  const lastPreview = [...toolCalls]
    .reverse()
    .find((tc) => tc.name === "preview_order" && !tc.is_error);
  if (lastPreview) {
    return `${lastPreview.output_summary} Shall I place this order?`;
  }

  const lastSearch = [...toolCalls]
    .reverse()
    .find(
      (tc) =>
        (tc.name === "search_restaurants" || tc.name === "get_menu") &&
        !tc.is_error,
    );
  if (lastSearch) {
      const searchResult = lastSearch.output_summary.match(
        /^Found (\d+) restaurant\(s\) in ([^.]+?)(?: \(showing \d+; hidden_for_safety: [^)]+\))?\.\s*(.*)$/s,
      );
      if (searchResult) {
        const countText = searchResult[1] ?? "0";
        const city = searchResult[2] ?? "your city";
        const rawRows = searchResult[3] ?? "";
        const count = Number(countText);
        if (count === 0) {
          return `I couldn't find matching options in ${city}. Try another cuisine or relax a filter.`;
        }
        const rows = rawRows
          .split(" | ")
          .map((row) => row.replace(/^R\d+\s/, "").replace(/\[D\d+\]\s/g, ""))
          .join("; ");
        return `I found ${count === 1 ? "one option" : `${count} options`} in ${city}: ${rows}. Would you like me to add ${count === 1 ? "it" : "one"} to your cart?`;
    }
      return lastSearch.output_summary.replace(
        /\s*\(hidden_for_safety: [^)]+\)/g,
        "",
      );
  }

  const lastCart = [...toolCalls]
    .reverse()
    .find(
      (tc) =>
        (tc.name === "add_to_cart" ||
          tc.name === "update_cart_item" ||
          tc.name === "view_cart" ||
          tc.name === "clear_cart") &&
        !tc.is_error,
    );
  if (lastCart) {
    return lastCart.output_summary;
  }

  const lastTool = toolCalls[toolCalls.length - 1];
  if (lastTool?.is_error) {
    return `I couldn't complete that request: ${lastTool.output_summary}`;
  }
  if (lastTool) {
    return lastTool.output_summary;
  }

  return "I'm sorry, I couldn't generate a response just now. Could you please clarify what you'd like to order?";
}

function extractLastAssistantMessage(
  history: Array<{ role: string; content: string }>,
): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg && msg.role === "assistant") {
      return msg.content;
    }
  }
  return null;
}

export function buildGenieTools(params: {
  db: TwiggyDb;
  userId: string;
  conversationId: string;
  gateState: ConversationGateState;
  currentUserMessage: string;
  currentTurnStartedAt: Date;
  previousAssistantMessage: string | null;
  recordedToolCalls: PersistedToolCall[];
  onToolCallEvent?: (record: PersistedToolCall) => void;
  now: () => Date;
}): ToolSet {
  const {
    db,
    userId,
    conversationId,
    gateState,
    currentUserMessage,
    currentTurnStartedAt,
    previousAssistantMessage,
    recordedToolCalls,
    onToolCallEvent,
    now,
  } = params;

  let previewedInThisTurn = false;
  const toolSet: ToolSet = {};
  const allowCartActions = hasExplicitCartIntent(currentUserMessage);

  for (const def of TWIGGY_TOOLS) {
    const typedDef = def as unknown as TwiggyToolDefinition;
    if (CART_ACTION_TOOLS.has(typedDef.name) && !allowCartActions) {
      continue;
    }

    toolSet[typedDef.name] = tool({
      description: typedDef.description,
      inputSchema: getGenieToolInputSchema(
        typedDef.name,
        typedDef.inputSchema,
      ),
      // Return compact text summary (+ essential IDs) to the model context instead
      // of full structuredContent JSON (MCP clients still receive structuredContent).
      execute: async (rawInput: unknown) => {
        const startedAt = Date.now();
        let envelope;

        if (
          typedDef.name === "search_restaurants" &&
          !hasSearchAnchor(rawInput)
        ) {
          envelope = mapToolError(
            new AppError(
              400,
              "SEARCH_ANCHOR_REQUIRED",
              "Ask the user which dish, cuisine, or filter they want before searching.",
            ),
          );
        } else if (typedDef.name === "place_order") {
          const parsedInput = typedDef.inputSchema.safeParse(rawInput ?? {});
          if (!parsedInput.success) {
            envelope = mapToolError(parsedInput.error);
          } else {
            const args = parsedInput.data as {
              confirmation_id: string;
              acknowledge_extra?: boolean;
            };
            try {
              assertOrderGateAllowed({
                conversation: gateState,
                currentUserMessage,
                currentTurnStartedAt,
                requestedConfirmationId: args.confirmation_id,
                requestedAcknowledgeExtra: args.acknowledge_extra ?? false,
                previewedInThisTurn,
                previousAssistantMessage,
              });
              envelope = await runTwiggyTool(typedDef, db, userId, args);
              if (!envelope.isError) {
                gateState.pendingConfirmationId = null;
                gateState.pendingRequiresExtra = false;
                gateState.pendingExtraPrompted = false;
                gateState.pendingSetAt = null;
                await clearPendingConfirmation(db, userId, conversationId);
              }
            } catch (error) {
              envelope = mapToolError(error);
            }
          }
        } else {
          envelope = await runTwiggyTool(typedDef, db, userId, rawInput);

          if (!envelope.isError) {
            if (typedDef.name === "preview_order") {
              const sc = envelope.structuredContent as {
                confirmation_id: string;
                requires_extra_confirmation: boolean;
              };
              const setAt = now();
              previewedInThisTurn = true;
              gateState.pendingConfirmationId = sc.confirmation_id;
              gateState.pendingRequiresExtra = sc.requires_extra_confirmation;
              gateState.pendingExtraPrompted = false;
              gateState.pendingSetAt = setAt;
              await setPendingConfirmation(
                db,
                userId,
                conversationId,
                sc.confirmation_id,
                sc.requires_extra_confirmation,
                setAt,
              );
            } else if (isCartMutatingTool(typedDef.name)) {
              gateState.pendingConfirmationId = null;
              gateState.pendingRequiresExtra = false;
              gateState.pendingExtraPrompted = false;
              gateState.pendingSetAt = null;
              await clearPendingConfirmation(db, userId, conversationId);
            }
          }
        }

        const summary = summarizeOutput(envelope);
        const record: PersistedToolCall = {
          name: typedDef.name,
          input: rawInput ?? {},
          output_summary: summary,
          duration_ms: Math.max(0, Date.now() - startedAt),
          is_error: Boolean(envelope.isError),
        };
        recordedToolCalls.push(record);
        onToolCallEvent?.(record);

        return envelope.isError ? `ERROR: ${summary}` : summary;
      },
    });
  }

  return toolSet;
}

export async function runGenieTurn(
  options: RunGenieTurnOptions,
): Promise<GenieTurnResult> {
  const { db, userId, message, enableFastPath = true } = options;
  const turnNow = options.now ?? new Date();

  if (options.rateLimit !== false) {
    checkUserRateLimit(userId, options.rateLimit, turnNow.getTime());
  }

  const profile = await getProfile(db, userId);
  const conversation = await getOrCreateConversation(
    db,
    userId,
    options.conversationId,
  );
  const priorHistory = await getConversationHistory(
    db,
    userId,
    conversation.id,
  );
  const previousAssistantMessage = extractLastAssistantMessage(
    priorHistory.messages,
  );

  await saveChatMessage(db, {
    conversationId: conversation.id,
    userId,
    role: "user",
    content: message,
    createdAt: turnNow,
  });

  const gateState: ConversationGateState = {
    pendingConfirmationId: conversation.pendingConfirmationId,
    pendingRequiresExtra: conversation.pendingRequiresExtra,
    pendingExtraPrompted: conversation.pendingExtraPrompted,
    pendingSetAt: conversation.pendingSetAt,
  };

  // Deterministic fast path: plain affirmative with a valid prior-turn confirmation
  // places the order without invoking the LLM.
  const affirmative = classifyAffirmative(message);
  const hasPriorPending =
    gateState.pendingConfirmationId !== null &&
    gateState.pendingSetAt !== null &&
    gateState.pendingSetAt.getTime() < turnNow.getTime();
  const canFastPathExtra =
    !gateState.pendingRequiresExtra ||
    (gateState.pendingExtraPrompted &&
      previousAssistantMessage !== null &&
      isExtraConfirmationQuestion(previousAssistantMessage));

  if (
    enableFastPath &&
    hasPriorPending &&
    affirmative.isAffirmative &&
    canFastPathExtra
  ) {
    const confirmationId = gateState.pendingConfirmationId!;
    const ackExtra = gateState.pendingRequiresExtra;
    let resolveCompletion!: (
      value: Awaited<GenieTurnResult["completion"]>,
    ) => void;
    let rejectCompletion!: (reason: unknown) => void;
    const completion = new Promise<Awaited<GenieTurnResult["completion"]>>(
      (resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      },
    );
    void completion.catch(() => {});

    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        const startedAt = Date.now();
        let assistantText = "";
        let toolRecord: PersistedToolCall;

        try {
          const order = await placeOrder(db, userId, confirmationId, ackExtra, {
            now: turnNow,
          });
          await clearPendingConfirmation(db, userId, conversation.id);
          gateState.pendingConfirmationId = null;
          gateState.pendingRequiresExtra = false;
          gateState.pendingExtraPrompted = false;
          gateState.pendingSetAt = null;

          assistantText = `Order ${order.id} placed (${order.status}). Total ₹${order.total}, ETA ${order.eta_minutes} min.`;
          toolRecord = {
            name: "place_order",
            input: {
              confirmation_id: confirmationId,
              acknowledge_extra: ackExtra,
            },
            output_summary: assistantText,
            duration_ms: Math.max(0, Date.now() - startedAt),
            is_error: false,
          };
        } catch (err) {
          const mapped = mapToolError(err);
          const errText = mapped.content[0]?.text ?? "Unable to place order.";
          assistantText = `Could not place order: ${errText}`;
          toolRecord = {
            name: "place_order",
            input: {
              confirmation_id: confirmationId,
              acknowledge_extra: ackExtra,
            },
            output_summary: errText,
            duration_ms: Math.max(0, Date.now() - startedAt),
            is_error: true,
          };
        }

        const textId = `txt_fast_${Date.now()}`;
        writer.write({ type: "data-tool-call", data: toolRecord });
        writer.write({ type: "text-start", id: textId });
        writer.write({ type: "text-delta", id: textId, delta: assistantText });
        writer.write({ type: "text-end", id: textId });

        await saveChatMessage(db, {
          conversationId: conversation.id,
          userId,
          role: "assistant",
          content: assistantText,
          toolCalls: [toolRecord],
        });

        resolveCompletion({
          assistantText,
          toolCalls: [toolRecord],
          pendingConfirmationId: gateState.pendingConfirmationId,
          pendingRequiresExtra: gateState.pendingRequiresExtra,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          provider: "fast-path",
          model: "deterministic",
          fallbackUsed: false,
        });
      },
      onError: (err) => {
        rejectCompletion(err);
        return err instanceof AppError ? err.message : "An error occurred.";
      },
    });

    return {
      conversationId: conversation.id,
      stream,
      usedFastPath: true,
      completion,
    };
  }

  let primaryModel: LanguageModel;
  let primaryProvider = options.providerName ?? "custom";
  let primaryModelId = options.modelId ?? "custom";
  let fallbackModel: LanguageModel | null = options.fallbackModel ?? null;
  let fallbackProvider = options.fallbackProviderName ?? "fallback";
  let fallbackModelId = options.fallbackModelId ?? "fallback";

  if (options.model) {
    primaryModel = options.model;
  } else {
    const primaryConfig = resolveLlmConfig(
      options.providerName || options.modelId
        ? { provider: options.providerName, model: options.modelId }
        : undefined,
    );
    primaryModel = createLanguageModel(primaryConfig);
    primaryProvider = primaryConfig.provider;
    primaryModelId = primaryConfig.modelId;

    if (!fallbackModel) {
      const fbConfig = resolveFallbackLlmConfig(primaryConfig.provider);
      if (fbConfig) {
        fallbackModel = createLanguageModel(fbConfig);
        fallbackProvider = fbConfig.provider;
        fallbackModelId = fbConfig.modelId;
      }
    }
  }

  const system = buildGenieSystemPrompt(profile);
  const modelMessages = buildModelMessages([
    ...priorHistory.messages.slice(-8),
    { role: "user", content: message },
  ]);
  const recordedToolCalls: PersistedToolCall[] = [];

  let resolveCompletion!: (
    value: Awaited<GenieTurnResult["completion"]>,
  ) => void;
  let rejectCompletion!: (reason: unknown) => void;
  const completion = new Promise<Awaited<GenieTurnResult["completion"]>>(
    (resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    },
  );
  void completion.catch(() => {});

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      try {
        writer.write({
          type: "data-conversation",
          data: { conversationId: conversation.id },
        });

        const tools = buildGenieTools({
          db,
          userId,
          conversationId: conversation.id,
          gateState,
          currentUserMessage: message,
          currentTurnStartedAt: turnNow,
          previousAssistantMessage,
          recordedToolCalls,
          onToolCallEvent: (record) => {
            writer.write({ type: "data-tool-call", data: record });
          },
          now: () => options.now ?? new Date(),
        });

        let activeModel = primaryModel;
        let activeProvider = primaryProvider;
        let activeModelId = primaryModelId;
        let fallbackUsed = false;

        let assistantText = "";
        let totalUsage: {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
        } = {};

        const attemptStream = async (modelToUse: LanguageModel) => {
          let streamError: unknown;
          const result = streamText({
            model: modelToUse,
            system,
            messages: modelMessages,
            tools,
            stopWhen: stepCountIs(GENIE_MAX_STEPS),
            maxRetries: 0,
            onError: ({ error }) => {
              streamError = error;
            },
          });
          const uiStreamReader = result.toUIMessageStream().getReader();
          writer.merge(new ReadableStream({
            async pull(controller) {
              while (true) {
                try {
                  const { done, value } = await uiStreamReader.read();
                  if (done) {
                    controller.close();
                    return;
                  }
                  if (value.type === "error") {
                    streamError ??= new Error(value.errorText);
                    continue;
                  }
                  controller.enqueue(value);
                  return;
                } catch (error) {
                  streamError ??= error;
                  controller.close();
                  return;
                }
              }
            },
            cancel(reason) {
              return uiStreamReader.cancel(reason);
            },
          }));
          const [text, usage] = await Promise.all([
            result.text,
            Promise.resolve(result.totalUsage).catch(() => undefined),
          ]);
          if (streamError !== undefined) {
            throw streamError;
          }
          return { text: text ?? "", usage: usage ?? {} };
        };

        try {
          const out = await attemptStream(activeModel);
          assistantText = out.text;
          totalUsage = out.usage;
        } catch (streamErr) {
          if (
            recordedToolCalls.length === 0 &&
            fallbackModel &&
            isQuotaOrServerError(streamErr)
          ) {
            console.warn(
              `[genie] Primary provider ${primaryProvider}/${primaryModelId} failed (${streamErr instanceof Error ? streamErr.message : "error"}); failing over to ${fallbackProvider}/${fallbackModelId}.`,
            );
            activeModel = fallbackModel;
            activeProvider = fallbackProvider;
            activeModelId = fallbackModelId;
            fallbackUsed = true;
            const out = await attemptStream(activeModel);
            assistantText = out.text;
            totalUsage = out.usage;
          } else if (recordedToolCalls.length === 0) {
            throw streamErr;
          } else {
            console.warn(
              "[genie] Stream ended with error after tool calls:",
              streamErr instanceof Error ? streamErr.message : "Unknown error",
            );
            assistantText = buildDeterministicFallbackReply(recordedToolCalls);
          }
        }

        let inputTokens = totalUsage.inputTokens ?? 0;
        let outputTokens = totalUsage.outputTokens ?? 0;

        // Never return or persist an empty reply: run one extra call with toolChoice="none",
        // then fall back deterministically to the last tool results.
        if (!assistantText.trim()) {
          const toolContext =
            recordedToolCalls.length > 0
              ? `Tool results from this turn:\n${recordedToolCalls.map((t) => `- ${t.name}: ${t.output_summary}`).join("\n")}`
              : "No tool calls returned data.";

          let recovered = "";
          try {
            const extra = await generateText({
              model: activeModel,
              system,
              messages: [
                ...modelMessages,
                {
                  role: "user",
                  content: `${toolContext}\n\nReply to the user now, summarising what you found or why nothing could be done.`,
                },
              ],
              tools,
              toolChoice: "none",
              maxRetries: 0,
            });
            recovered = (extra.text ?? "").trim();
            inputTokens += extra.totalUsage?.inputTokens ?? 0;
            outputTokens += extra.totalUsage?.outputTokens ?? 0;
          } catch (recoverErr) {
            console.warn(
              "[genie] Empty-reply recovery generation failed:",
              recoverErr instanceof Error
                ? recoverErr.message
                : "Unknown error",
            );
          }

          assistantText =
            recovered || buildDeterministicFallbackReply(recordedToolCalls);

          const fallbackId = `txt_recover_${Date.now()}`;
          writer.write({ type: "text-start", id: fallbackId });
          writer.write({
            type: "text-delta",
            id: fallbackId,
            delta: assistantText,
          });
          writer.write({ type: "text-end", id: fallbackId });
        }

        const usage: TokenUsageSummary = {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        };

        await saveChatMessage(db, {
          conversationId: conversation.id,
          userId,
          role: "assistant",
          content: assistantText,
          toolCalls: recordedToolCalls.length > 0 ? recordedToolCalls : null,
        });

        if (
          gateState.pendingConfirmationId &&
          gateState.pendingRequiresExtra &&
          isExtraConfirmationQuestion(assistantText)
        ) {
          gateState.pendingExtraPrompted = true;
          await setPendingExtraPrompted(db, userId, conversation.id, true);
        }

        resolveCompletion({
          assistantText,
          toolCalls: recordedToolCalls,
          pendingConfirmationId: gateState.pendingConfirmationId,
          pendingRequiresExtra: gateState.pendingRequiresExtra,
          usage,
          provider: activeProvider,
          model: activeModelId,
          fallbackUsed,
        });
      } catch (err) {
        rejectCompletion(err);
        throw err;
      }
    },
    onError: (err) => {
      console.error(
        "[genie] Stream error:",
        err instanceof Error ? err.message : "Unknown error",
      );
      if (isRateLimitError(err)) {
        return "LLM_RATE_LIMITED: Providers are temporarily at their request limit. Please wait about a minute and try again.";
      }
      if (err instanceof AppError) return `LLM_UNAVAILABLE: ${err.message}`;
      return "LLM_UNAVAILABLE: Chat request failed.";
    },
  });

  return {
    conversationId: conversation.id,
    stream,
    usedFastPath: false,
    completion,
  };
}
