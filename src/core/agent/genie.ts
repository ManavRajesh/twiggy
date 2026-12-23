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
  getGenieToolDescription,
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
import {
  buildGenieSystemPrompt,
  formatGenieProfile,
} from "./prompt";
import {
  createLanguageModel,
  isRateLimitError,
  isQuotaOrServerError,
  resolveFallbackLlmConfig,
  resolveLlmConfig,
} from "./provider";
import { checkUserRateLimit, type RateLimitConfig } from "./rate-limit";

export const GENIE_MAX_STEPS = 6;
const FALLBACK_INPUT_TOKEN_BUDGET = 6_000;
const FALLBACK_MAX_OUTPUT_TOKENS = 768;
const BUSY_MESSAGE = "The assistant is busy, please try again in a minute.";

const CART_ACTION_TOOLS = new Set([
  "add_to_cart",
  "update_cart_item",
  "clear_cart",
  "preview_order",
  "cancel_order",
]);

function hasConcreteAnchor(message: string): boolean {
  return /(?:₹\s*\d+|\b\d+\s*(?:min|mins|minutes?)\b|\b(?:spic(?:y|e)|mild|hot|sweet|under|below|within|less than|cheaper|faster|cuisine|dish|biryani|dosa|idli|paneer|chinese|south indian|north indian|italian|mexican|thai|pizza|burger|pasta|chole|manchurian)\b)/i.test(
    message,
  );
}

function hasExplicitCartIntent(message: string): boolean {
  return (
    /\b(?:add|put|include|remove|delete|clear|empty|update|change|increase|decrease|swap|replace|preview|order|buy|purchase|checkout|cancel)\b|\bget me\b|\bi(?:'ll| will) take\b|\bmake it (?:\d+|one|two|three|four)\b/i.test(
      message,
    ) || hasConcreteAnchor(message)
  );
}

function hasExplicitCartEditIntent(message: string): boolean {
  return /\b(?:add|put|include|remove|delete|clear|empty|update|change|increase|decrease|swap|replace)\b|\bmake it (?:\d+|one|two|three|four)\b/i.test(
    message,
  );
}

function hasExplicitCancelIntent(message: string): boolean {
  return /\bcancel\b/i.test(message);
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

type HistoryMessage = {
  role: string;
  content: string;
  tool_calls?: PersistedToolCall[] | null;
};

function isQuantityReference(message: string): boolean {
  return /\bmake it (?:\d+|one|two|three|four)\b/i.test(message);
}

function getLastSearchSummary(history: HistoryMessage[]): string | null {
  for (let index = history.length - 1; index >= 0; index--) {
    const calls = history[index]?.tool_calls;
    const search = calls?.find(
      (call) =>
        (call.name === "search_restaurants" || call.name === "get_menu") &&
        !call.is_error,
    );
    if (search) return search.output_summary.slice(0, 600);
  }
  return null;
}

function buildModelMessages(
  history: HistoryMessage[],
  currentMessage: string,
): ModelMessage[] {
  const messages: ModelMessage[] = [];
  const rows = history.slice(-5);
  const recentSearch = isQuantityReference(currentMessage)
    ? getLastSearchSummary(history.slice(0, -1))
    : null;

  for (const [index, row] of rows.entries()) {
    const content =
      row.content.length > 700 ? `${row.content.slice(0, 697)}...` : row.content;
    if (row.role === "user") {
      if (recentSearch && index === rows.length - 1) {
        messages.push({
          role: "assistant",
          content: `Most recent safe search results (top-ranked dish first; use its dish ID if the cart is empty): ${recentSearch}`,
        });
      }
      messages.push({ role: "user", content });
    } else if (row.role === "assistant") {
      messages.push({ role: "assistant", content });
    }
  }
  return messages;
}

function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 3);
}

function estimateModelContext(
  system: string,
  profile: string,
  messages: ModelMessage[],
  tools: ToolSet,
): { system: number; profile: number; tools: number; history: number; total: number } {
  const toolDefinitions = Object.keys(tools).map((name) => {
    const definition = TWIGGY_TOOLS.find((item) => item.name === name);
    if (!definition) return { name };
    const typedDefinition = definition as unknown as TwiggyToolDefinition;
    return {
      name,
      description: getGenieToolDescription(name),
      inputSchema: z.toJSONSchema(
        getGenieToolInputSchema(name, typedDefinition.inputSchema),
        { unrepresentable: "any" },
      ),
    };
  });
  const systemTokens = estimateTokens(system);
  const toolsTokens = estimateTokens(JSON.stringify(toolDefinitions));
  const historyTokens = estimateTokens(JSON.stringify(messages));
  return {
    system: systemTokens,
    profile: estimateTokens(profile),
    tools: toolsTokens,
    history: historyTokens,
    total: systemTokens + toolsTokens + historyTokens,
  };
}

function summarizeOutput(envelope: {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}): string {
  const text = envelope.content[0]?.text ?? "";
  return text.length > 600 ? `${text.slice(0, 597)}...` : text;
}

function summarizeEmptySearchForGenie(
  toolName: string,
  structuredContent: unknown,
): string | null {
  if (
    toolName !== "search_restaurants" ||
    typeof structuredContent !== "object" ||
    structuredContent === null
  ) {
    return null;
  }
  const result = structuredContent as {
    city?: unknown;
    restaurants?: unknown;
    diagnostics?: Record<string, unknown>;
  };
  if (
    !Array.isArray(result.restaurants) ||
    result.restaurants.length > 0 ||
    typeof result.diagnostics !== "object" ||
    result.diagnostics === null
  ) {
    return null;
  }
  const diagnostics = result.diagnostics;
  const reasons = [
    ["cuisine matches", "cuisine_matches"],
    ["excluded by allergens", "hidden_by_allergen"],
    ["excluded by diet", "hidden_by_diet"],
    ["over price", "over_price"],
    ["over ETA", "over_eta"],
    ["spice mismatches", "spice_mismatch"],
    ["closed", "closed"],
  ]
    .map(([label, key]) =>
      typeof diagnostics[key!] === "number"
        ? `${diagnostics[key!]} ${label}`
        : null,
    )
    .filter((reason): reason is string => reason !== null)
    .join("; ");
  const cuisines = Array.isArray(diagnostics.available_cuisines_in_city)
    ? diagnostics.available_cuisines_in_city.filter(
        (cuisine): cuisine is string => typeof cuisine === "string",
      )
    : [];
  const alternativeText =
    cuisines.length > 0 ? ` Available cuisines: ${cuisines.join(", ")}.` : "";
  const city = typeof result.city === "string" ? result.city : "your city";
  return `Found 0 restaurant(s) in ${city}. Why no matches: ${reasons || "no safe items matched the filters"}.${alternativeText}`;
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
          const reasons = rawRows.replace(/^Why no matches:\s*/i, "");
          const cuisines = rawRows.match(/Available cuisines:\s*([^.]+)/i)?.[1];
          const reasonText = reasons
            .split(" Available cuisines:")[0]
            ?.replace(/\.$/, "");
          const explanation = reasonText ? ` ${reasonText}.` : "";
          const alternative = cuisines
            ? ` Available cuisines include ${cuisines.trim()}.`
            : "";
          return `I couldn't find a match in ${city}.${explanation}${alternative} Would you like to try a different filter?`;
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

  return BUSY_MESSAGE;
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
  const allowCartEdits = hasExplicitCartEditIntent(currentUserMessage);
  const allowCancel = hasExplicitCancelIntent(currentUserMessage);

  for (const def of TWIGGY_TOOLS) {
    const typedDef = def as unknown as TwiggyToolDefinition;
    if (CART_ACTION_TOOLS.has(typedDef.name) && !allowCartActions) {
      continue;
    }
    if (
      (typedDef.name === "update_cart_item" ||
        typedDef.name === "clear_cart") &&
      !allowCartEdits
    ) {
      continue;
    }
    if (typedDef.name === "cancel_order" && !allowCancel) {
      continue;
    }

    toolSet[typedDef.name] = tool({
    description: getGenieToolDescription(typedDef.name),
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

        const summary =
          summarizeEmptySearchForGenie(
            typedDef.name,
            envelope.structuredContent,
          ) ?? summarizeOutput(envelope);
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
        writer.write({
          type: "data-provider",
          data: { provider: "fast-path", model: "deterministic", fallbackUsed: false },
        });
        writer.write({ type: "text-start", id: textId });
        writer.write({ type: "text-delta", id: textId, delta: assistantText });
        writer.write({ type: "text-end", id: textId });

        await saveChatMessage(db, {
          conversationId: conversation.id,
          userId,
          role: "assistant",
          content: assistantText,
          toolCalls: [toolRecord],
          provider: "fast-path",
          model: "deterministic",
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
    ...priorHistory.messages,
    { role: "user", content: message },
  ], message);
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
        const contextEstimate = estimateModelContext(
          system,
          formatGenieProfile(profile),
          modelMessages,
          tools,
        );
        console.info(
          `[genie] context tokens estimate: system=${contextEstimate.system} (profile=${contextEstimate.profile}, included), tools=${contextEstimate.tools}, history=${contextEstimate.history}, total=${contextEstimate.total}`,
        );

        let activeModel = primaryModel;
        let activeProvider = primaryProvider;
        let activeModelId = primaryModelId;
        let fallbackUsed = false;
        let skipModelRecovery = false;

        let assistantText = "";
        let totalUsage: {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
        } = {};

        const attemptStream = async (
          modelToUse: LanguageModel,
          maxOutputTokens?: number,
        ) => {
          let streamError: unknown;
          const result = streamText({
            model: modelToUse,
            system,
            messages: modelMessages,
            tools,
            stopWhen: stepCountIs(GENIE_MAX_STEPS),
            maxRetries: 0,
            ...(maxOutputTokens ? { maxOutputTokens } : {}),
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
            if (contextEstimate.total > FALLBACK_INPUT_TOKEN_BUDGET) {
              console.warn(
                `[genie] fallback skipped: estimated input ${contextEstimate.total} exceeds ${FALLBACK_INPUT_TOKEN_BUDGET} tokens.`,
              );
              activeProvider = "deterministic";
              activeModelId = "busy-fallback";
              skipModelRecovery = true;
            } else {
              activeModel = fallbackModel;
              activeProvider = fallbackProvider;
              activeModelId = fallbackModelId;
              fallbackUsed = true;
              console.warn(
                `[genie] fallback provider used: ${fallbackProvider}/${fallbackModelId}`,
              );
              try {
                const out = await attemptStream(
                  activeModel,
                  FALLBACK_MAX_OUTPUT_TOKENS,
                );
                assistantText = out.text;
                totalUsage = out.usage;
              } catch (fallbackError) {
                console.warn(
                  `[genie] fallback provider failed (${fallbackError instanceof Error ? fallbackError.name : "unknown error"}); returning busy message.`,
                );
                activeProvider = "deterministic";
                activeModelId = "busy-fallback";
                skipModelRecovery = true;
              }
            }
          } else if (recordedToolCalls.length === 0) {
            console.warn("[genie] provider unavailable; returning busy message.");
            activeProvider = "deterministic";
            activeModelId = "busy-fallback";
            skipModelRecovery = true;
          } else {
            console.warn("[genie] stream failed after tool calls; using tool summary.");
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
          const canRecoverWithModel =
            !skipModelRecovery &&
            (activeProvider !== fallbackProvider ||
              contextEstimate.total <= FALLBACK_INPUT_TOKEN_BUDGET);
          if (canRecoverWithModel) {
            try {
              const extra = await generateText({
                model: activeModel,
                system,
                messages: [
                  ...modelMessages,
                  {
                    role: "user",
                    content: `${toolContext}\n\nReply to the user now. Explain why no matches were found using the diagnostics, or summarize the preview.`,
                  },
                ],
                tools,
                toolChoice: "none",
                maxRetries: 0,
                ...(fallbackUsed
                  ? { maxOutputTokens: FALLBACK_MAX_OUTPUT_TOKENS }
                  : {}),
              });
              recovered = (extra.text ?? "").trim();
              inputTokens += extra.totalUsage?.inputTokens ?? 0;
              outputTokens += extra.totalUsage?.outputTokens ?? 0;
            } catch (recoverError) {
              console.warn(
                `[genie] final-text generation failed (${recoverError instanceof Error ? recoverError.name : "unknown error"}); using deterministic reply.`,
              );
            }
          }

          assistantText = recovered || buildDeterministicFallbackReply(recordedToolCalls);
          if (!recovered) {
            activeProvider = "deterministic";
            activeModelId = recordedToolCalls.length > 0
              ? "tool-summary"
              : "busy-fallback";
          }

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

        if (!assistantText.trim()) {
          assistantText = BUSY_MESSAGE;
          activeProvider = "deterministic";
          activeModelId = "busy-fallback";
        }
        writer.write({
          type: "data-provider",
          data: {
            provider: activeProvider,
            model: activeModelId,
            fallbackUsed,
          },
        });

        await saveChatMessage(db, {
          conversationId: conversation.id,
          userId,
          role: "assistant",
          content: assistantText,
          toolCalls: recordedToolCalls.length > 0 ? recordedToolCalls : null,
          provider: activeProvider,
          model: activeModelId,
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
