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
import { getCart, removeItem, setQty } from "../commerce/cart";
import { allergenSchema, vegTypeSchema } from "../data/schemas";
import { AppError } from "../domain/errors";
import {
  placeOrder,
  previewOrder,
  previewOrderResultSchema,
  type PreviewOrderResult,
} from "../guardrails/confirmations";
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
  LlmProviderRequestError,
  createLanguageModel,
  isRateLimitError,
  isQuotaOrServerError,
  resolveFallbackLlmConfig,
  resolveLlmConfig,
} from "./provider";
import { checkUserRateLimit, type RateLimitConfig } from "./rate-limit";
import {
  formatVagueClarificationQuestion,
  getCityCatalogVocabulary,
  isVagueFirstTurnMessage,
} from "./vague";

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
    /\b(?:add|put|include|remove|delete|clear|empty|update|change|increase|decrease|swap|replace|preview|order|buy|purchase|checkout|cancel)\b|\bget me\b|\bi(?:'ll| will) take\b|\bmake it (?:\d+|one|two|three|four)\b|\b(?:the|this|that|first|second|third|last|cheaper|spicier|milder|best)\s+one\b/i.test(
      message,
    ) ||
    hasConcreteAnchor(message) ||
    classifyAffirmative(message).isAffirmative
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

function extractNamedRestaurant(message: string): string | null {
  const match = message.match(
    /\b(?:from|at)\s+["“]?([^,"”?.!]+?)(?=\s+(?:please|whatever|anything|for|with|and)\b|[,?.!]|$)/i,
  );
  const name = match?.[1]?.trim().replace(/["”]+$/g, "");
  return name && name.length >= 3 ? name : null;
}

function normalizeRestaurantName(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function searchReferencesNamedRestaurant(query: unknown, name: string): boolean {
  if (typeof query !== "string") return false;
  const requestedTokens = normalizeRestaurantName(name)
    .split(/\s+/)
    .filter((token) => token.length > 1 && !/^\d+$/.test(token));
  const queryTokens = new Set(
    normalizeRestaurantName(query)
      .split(/\s+/)
      .filter((token) => token.length > 1 && !/^\d+$/.test(token)),
  );
  return requestedTokens.some((token) => queryTokens.has(token));
}

const NEGATION_BEFORE_MUTATION =
  /\b(?:not|no|never|nothing|none|didn'?t|don'?t|doesn'?t|haven'?t|hasn'?t|hadn'?t|won'?t|can'?t|cannot|couldn'?t|unable to|without)\s+(?:\w+\s+){0,3}$/i;

const QUESTION_BEFORE_MUTATION =
  /\b(?:shall|should|can|could|may|would|will|do you want me to|would you like me to)\s+(?:i|we)?\s*$/i;

const FILTER_REMOVAL_CONTEXT =
  /\bremoved\s+(?:by|due to|because of|for|from (?:the )?(?:search|menu|results|options)|by (?:your )?(?:diet|allergen|allergy|filter|price|eta|spice|rating))/i;

function matchIsNegatedOrQuestion(text: string, index: number): boolean {
  const clauseStart = Math.max(
    text.lastIndexOf(".", index),
    text.lastIndexOf("!", index),
    text.lastIndexOf("?", index),
    text.lastIndexOf(";", index),
    text.lastIndexOf("\n", index),
  );
  const prefix = text.slice(clauseStart + 1, index);
  return (
    NEGATION_BEFORE_MUTATION.test(prefix) ||
    QUESTION_BEFORE_MUTATION.test(prefix)
  );
}

function hasUnnegatedMatch(
  text: string,
  pattern: RegExp,
  skipFilterRemoval = false,
): boolean {
  const global = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
  );
  for (const match of text.matchAll(global)) {
    const idx = match.index ?? 0;
    if (matchIsNegatedOrQuestion(text, idx)) continue;
    if (skipFilterRemoval) {
      const snippet = text.slice(idx, idx + match[0].length + 60);
      if (FILTER_REMOVAL_CONTEXT.test(snippet)) continue;
    }
    return true;
  }
  return false;
}

function claimsCartMutation(text: string): boolean {
  return (
    hasUnnegatedMatch(
      text,
      /\b(?:i|we)(?:'ve)?\s+(?:(?:have|just|already)\s+)?(?:added|removed|updated|swapped|replaced|changed)\b|\b(?:maine|hamne)\s+(?:add|remove|update|swap|replace|change)\b/i,
      true,
    ) ||
    hasUnnegatedMatch(
      text,
      /\b(?:added|removed|updated|swapped|replaced|changed)\b.{0,45}\b(?:to|in|into|from)\s+(?:your|the)\s+cart\b/i,
      true,
    ) ||
    hasUnnegatedMatch(
      text,
      /\b(?:your|the)\s+cart\b.{0,35}\b(?:has been|is|was)?\s*(?:updated|changed|cleared|emptied)\b|\b(?:items?|quantity)\s+(?:has been|have been|was|were)?\s*(?:added|updated|swapped|replaced|changed)\b/i,
      false,
    ) ||
    hasUnnegatedMatch(
      text,
      /\b(?:cart|items?|dishes?)\b.{0,50}\b(?:add|jod|daal|hata|badal)\s+(?:kar\s+)?(?:diya|diye|di|kiya|kiye)\b/i,
      false,
    )
  );
}

function claimsOrderPreview(text: string): boolean {
  return (
    /\border\s+preview\b|\bpreview(?:ed|ing)?\s+(?:your\s+|the\s+)?order\b/i.test(
      text,
    ) ||
    /\b(?:shall|should|would|can|may)\s+i\s+(?:place|confirm)\s+(?:this\s+|your\s+|the\s+)?order\b/i.test(
      text,
    ) ||
    /\b(?:would you like|do you want)\s+(?:me\s+)?to\s+(?:place|confirm|proceed(?:\s+with)?)\s+(?:this\s+|your\s+|the\s+)?order\b/i.test(
      text,
    ) ||
    /\b(?:ready to|go ahead and)\s+(?:place|confirm)\b|\bproceed to checkout\b/i.test(
      text,
    ) ||
    /\b(?:kya\s+main|kya\s+aap)\b.{0,50}\b(?:order|place)\b/i.test(text) ||
    /\btotal\s*[:₹]/i.test(text)
  );
}

function claimsOrderPlaced(text: string): boolean {
  return (
    /\border\s+(?:has\s+been\s+)?placed\b|\bplaced successfully\b|\border confirmed\b|\byour order is confirmed\b/i.test(
      text,
    ) ||
    /\border\b.{0,35}\b(?:kar diya|ho gaya|place kar diya)\b/i.test(text)
  );
}

function isRomanizedHindi(text: string): boolean {
  return /\b(?:aap|ap|kya|hai|hain|mujhe|chahiye|mangwao|kar|karo|do|nahi|nahin|mein|iske|badle|batao|dikhao|kuch|accha|acha|badhiya|bhookh?|khana)\b/i.test(
    text,
  );
}

function renderOrderPreview(
  preview: PreviewOrderResult,
  userMessage: string,
): string {
  const hinglish = isRomanizedHindi(userMessage);
  const items = preview.items
    .map(
      (item) =>
        `- x${item.qty} ${item.name} — ₹${item.line_total} (₹${item.unit_price} each)`,
    )
    .join("\n");
  const extra = preview.requires_extra_confirmation
    ? preview.reasons.includes("OVER_REQUEST_CAP") && preview.max_total !== null
      ? `\nAdditional confirmation required: ${preview.reasons.join(", ")}. The total is ₹${preview.total}, which exceeds your stated ₹${preview.max_total} budget—would you like cheaper options instead, or do you want to continue?`
      : `\nAdditional confirmation required: ${preview.reasons.join(", ")}. The total is ₹${preview.total}; do you want to continue?`
    : "\nShall I place this order?";
  return (
    `${hinglish ? "Order ka preview:" : "Order Preview:"}\n` +
    `${hinglish ? "Restaurant" : "Restaurant"}: ${preview.restaurant.name}${preview.restaurant.flagged ? " (name sanitized)" : ""}\n` +
    `${hinglish ? "Items" : "Items"}:\n${items}\n` +
    `Total: ₹${preview.total}\nETA: ${preview.eta_minutes} minutes\n` +
    `Delivery address: ${preview.delivery_address}${extra}`
  );
}

function renderCartState(
  cart: Awaited<ReturnType<typeof getCart>>,
  userMessage: string,
): string {
  if (cart.items.length === 0) {
    return isRomanizedHindi(userMessage)
      ? "Maine koi item cart mein add nahi kiya hai, aur koi order place nahi hua."
      : "No items have been added to your cart, and no order has been placed.";
  }
  const items = cart.items
    .map((item) => `x${item.qty} ${item.name} — ₹${item.line_total}`)
    .join("; ");
  return `Your cart is at ${cart.restaurant?.name ?? "a restaurant"}: ${items}. Subtotal ₹${cart.subtotal}, ETA ${cart.eta_minutes} minutes. No order has been placed.`;
}

type PreviewToolResult = {
  confirmation_id: string;
  expires_at: string;
  items: PreviewOrderResult["items"];
  total: number;
  eta_minutes: number;
  max_total: number | null;
  requires_extra_confirmation: boolean;
  reasons: PreviewOrderResult["reasons"];
};

const previewToolResultSchema = z.object({
  confirmation_id: z.string(),
  expires_at: z.string(),
  items: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      veg_type: vegTypeSchema,
      spice_level: z.number().int().min(0).max(5),
      allergens: z.array(allergenSchema),
      qty: z.number().int().positive(),
      unit_price: z.number().int().nonnegative(),
      line_total: z.number().int().nonnegative(),
    }),
  ),
  total: z.number().int().nonnegative(),
  eta_minutes: z.number().int().positive(),
  max_total: z.number().int().positive().nullable(),
  requires_extra_confirmation: z.boolean(),
  reasons: z.array(
    z.enum(["OVER_BUDGET", "OVER_2000", "OVER_REQUEST_CAP"]),
  ),
});

function summarizePreview(preview: PreviewOrderResult): string {
  const items = preview.items
    .map((item) => `x${item.qty} ${item.name} · ₹${item.line_total}`)
    .join(" | ");
  const extra = preview.requires_extra_confirmation
    ? `, EXTRA CONFIRMATION REQUIRED (${preview.reasons.join(", ")})`
    : "";
  return `Preview ready: ${items} · total ₹${preview.total}, ETA ${preview.eta_minutes} min${extra}.`;
}

async function hydrateToolPreview(
  db: TwiggyDb,
  userId: string,
  result: PreviewToolResult,
): Promise<PreviewOrderResult | null> {
  const [cart, profile] = await Promise.all([
    getCart(db, userId),
    getProfile(db, userId),
  ]);
  if (
    !cart.restaurant ||
    cart.items.length !== result.items.length ||
    result.items.some((item) => {
      const cartItem = cart.items.find((candidate) => candidate.dish_id === item.dish_id);
      return (
        !cartItem ||
        cartItem.qty !== item.qty ||
        cartItem.unit_price !== item.unit_price
      );
    })
  ) {
    return null;
  }

  return previewOrderResultSchema.parse({
    confirmation_id: result.confirmation_id,
    restaurant: {
      id: cart.restaurant.id,
      name: cart.restaurant.name,
      city: cart.restaurant.city,
      is_open: cart.restaurant.is_open,
      flagged: cart.restaurant.flagged,
    },
    items: result.items,
    subtotal: result.total,
    total: result.total,
    eta_minutes: result.eta_minutes,
    travel_minutes: cart.travel_minutes,
    delivery_address: profile.address,
    max_total: result.max_total,
    requires_extra_confirmation: result.requires_extra_confirmation,
    reasons: result.reasons,
    expires_at: result.expires_at,
  });
}

function parseRequestedMaxTotal(message: string): number | undefined {
  const match = message.match(
    /\b(?:under|below|less than|at most|budget(?: of)?)\s*(?:₹|rs\.?\s*)?(\d{2,6})\b/i,
  );
  const value = match?.[1] ? Number(match[1]) : undefined;
  return value && Number.isSafeInteger(value) && value > 0 ? value : undefined;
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
  evaluationMode?: boolean;
  providerFetch?: typeof fetch;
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

function parseSimpleCartEdit(
  message: string,
): { qty: number; query: string } | null {
  const trimmed = message.trim();
  const removeMatch = trimmed.match(
    /^(?:remove|delete)\s+(?:the\s+)?([^?.!,]+)[.!?]*$/i,
  );
  if (removeMatch?.[1]) {
    return { qty: 0, query: removeMatch[1].trim() };
  }
  const qtyMatch = trimmed.match(
    /^(?:only|just|make it|change(?: it)? to|set(?: it)? to|update(?: it)? to)\s+(\d{1,2})(?:\s+(?:of\s+)?(?:the\s+)?([^?.!,]+?))?[.!?]*$/i,
  );
  if (qtyMatch?.[1]) {
    return { qty: Number(qtyMatch[1]), query: (qtyMatch[2] ?? "").trim() };
  }
  return null;
}

function findSingleMatchingCartLine(
  items: Awaited<ReturnType<typeof getCart>>["items"],
  query: string,
) {
  if (items.length === 0) return null;
  if (!query) {
    return items.length === 1 ? items[0]! : null;
  }
  const normalizedQuery = query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .trim();
  const tokens = normalizedQuery.split(/\s+/).filter((t) => t.length >= 3);
  const matches = items.filter((item) => {
    const name = item.name.toLowerCase();
    return (
      name.includes(normalizedQuery) ||
      (tokens.length > 0 && tokens.every((t) => name.includes(t)))
    );
  });
  return matches.length === 1 ? matches[0]! : null;
}

const WORD_QUANTITIES: Record<string, number> = {
  one: 1,
  ek: 1,
  two: 2,
  do: 2,
  pair: 2,
  double: 2,
  couple: 2,
  three: 3,
  teen: 3,
  four: 4,
  char: 4,
  five: 5,
  paanch: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

function extractRequestedQuantity(message: string): number | null {
  const cleaned = message
    // Remove currency amounts and price/ETA/constraint expressions first.
    .replace(/(?:₹|rs\.?\s*|inr\s*)\d+(?:,\d+)*/gi, " ")
    .replace(
      /\b(?:under|below|within|less than|over|above|at most|max|budget(?:\s+of)?)\s*\d+(?:,\d+)*/gi,
      " ",
    )
    .replace(
      /\b\d+\s*(?:min|mins|minutes?|hrs?|hours?|km|g|kg|ml|rs|rupees?|inr)\b/gi,
      " ",
    )
    .replace(/\bR\d{3}\b/gi, " ")
    // Ignore selection/ordinal phrases like "the first one", "that one", "cheaper one".
    .replace(
      /\b(?:the|this|that|first|second|third|fourth|fifth|last|next|another|other|which|any|each|cheaper|spicier|milder|best)\s+one\b/gi,
      " ",
    );

  const numericMatch = cleaned.match(/\b(\d{1,2})\b/);
  if (numericMatch?.[1]) {
    const value = Number(numericMatch[1]);
    if (Number.isInteger(value) && value >= 1) return value;
  }

  const wordMatch = cleaned.match(
    /\b(one|ek|two|do|pair|double|couple|three|teen|four|char|five|paanch|six|seven|eight|nine|ten)\b/i,
  );
  if (wordMatch?.[1]) {
    return WORD_QUANTITIES[wordMatch[1].toLowerCase()] ?? null;
  }

  return null;
}

function resolveRequestedQuantityFromHistory(
  currentMessage: string,
  priorMessages: HistoryMessage[] = [],
  maxUserTurns = 4,
): number | null {
  const direct = extractRequestedQuantity(currentMessage);
  if (direct !== null) return direct;

  let seenUserTurns = 1;
  for (let i = priorMessages.length - 1; i >= 0 && seenUserTurns < maxUserTurns; i--) {
    const row = priorMessages[i];
    if (!row) continue;
    if (row.role === "assistant" && Array.isArray(row.tool_calls)) {
      const cartReset = row.tool_calls.some(
        (tc) =>
          (tc.name === "clear_cart" || tc.name === "place_order") &&
          !tc.is_error,
      );
      if (cartReset) break;
    }
    if (row.role === "user") {
      seenUserTurns += 1;
      const qty = extractRequestedQuantity(row.content);
      if (qty !== null) return qty;
    }
  }
  return null;
}

function isQuantityReference(message: string): boolean {
  return /\bmake it (?:\d+|one|two|three|four)\b/i.test(message);
}

function emptyCartQuantityQuestion(message: string): string {
  const match = message.match(/\bmake it (\d+|one|two|three|four)\b/i);
  const quantity = match?.[1]?.toLowerCase() ?? "two";
  return `Which dish would you like ${quantity} of?`;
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
    safe_alternatives?: unknown;
    query_match_type?: unknown;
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
  const diagnosticKeys = [
    "restaurants_in_city_open",
    "restaurants_matching_query",
    "dishes_matching_query",
    "removed_by_allergen",
    "removed_by_diet",
    "removed_by_price",
    "removed_by_eta",
    "removed_by_spice",
    "removed_by_rating",
    "removed_by_closed",
  ];
  const diagnosticCounts = diagnosticKeys
    .map((key) =>
      typeof diagnostics[key] === "number"
        ? `${key}=${diagnostics[key]}`
        : null,
    )
    .filter((value): value is string => value !== null);
  const cuisines = Array.isArray(diagnostics.available_cuisines_in_city)
    ? diagnostics.available_cuisines_in_city.filter(
        (cuisine): cuisine is string => typeof cuisine === "string",
      )
    : [];
  const closestNames = Array.isArray(diagnostics.closest_restaurant_names)
    ? diagnostics.closest_restaurant_names.filter(
        (name): name is string => typeof name === "string",
      )
    : [];
  if (closestNames.length > 0) {
    diagnosticCounts.push(
      `closest_restaurant_names=[${closestNames.join(", ")}]`,
    );
  }
  const formattedDiagnostics = diagnosticCounts.join(", ");
  const alternatives = Array.isArray(result.safe_alternatives)
    ? result.safe_alternatives
        .filter(
          (alternative): alternative is Record<string, unknown> =>
            typeof alternative === "object" && alternative !== null,
        )
        .map((alternative) => {
          const name =
            typeof alternative.dish_name === "string"
              ? alternative.dish_name
              : typeof alternative.dish_id === "string"
                ? alternative.dish_id
                : "dish";
          const restaurant =
            typeof alternative.restaurant_name === "string"
              ? alternative.restaurant_name
              : typeof alternative.restaurant_id === "string"
                ? alternative.restaurant_id
                : "restaurant";
          const price =
            typeof alternative.price === "number"
              ? ` ₹${alternative.price}`
              : "";
          const eta =
            typeof alternative.eta_minutes === "number"
              ? ` ${alternative.eta_minutes}m`
              : "";
          return `${name} at ${restaurant}${price}${eta}`;
        })
        .join("; ")
    : "";
  const alternativeSummary = alternatives
    ? ` Verified safe alternatives: ${alternatives}.`
    : "";
  const city = typeof result.city === "string" ? result.city : "your city";
  const matchType =
    typeof result.query_match_type === "string"
      ? result.query_match_type
      : typeof diagnostics.query_match_type === "string"
        ? diagnostics.query_match_type
        : "none";
  return `Found 0 restaurant(s) in ${city} (query_match_type=${matchType}). Diagnostics: ${formattedDiagnostics}. Available cuisines: ${cuisines.join(", ") || "none"}.${alternativeSummary}`;
}

function stripInternalDiagnostics(text: string): string {
  return text
    .replace(/\bDiagnostics:\s*[^.\n]+\.?\s*/gi, "")
    .replace(/\s*\(query_match_type=[^)]+\)/gi, "")
    .replace(/\s*\(hidden_for_safety:[^)]+\)/gi, "")
    .replace(/\b(?:removed_by_[a-z]+|restaurants_in_city_open|restaurants_matching_query|dishes_matching_query|query_match_mode|closest_restaurant_names|available_cuisines_in_city)=\S*/gi, "")
    .replace(/\bR\d{3}\s+/g, "")
    .replace(/\[D\d{4}\]\s*/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function buildDeterministicFallbackReply(
  toolCalls: PersistedToolCall[],
): string {
  const lastPreview = [...toolCalls]
    .reverse()
    .find((tc) => tc.name === "preview_order" && !tc.is_error);
  if (lastPreview) {
    return `${stripInternalDiagnostics(lastPreview.output_summary)} Shall I place this order?`;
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
      /^Found (\d+) restaurant\(s\) in ([^.]+?)\.\s*(.*)$/s,
    );
    if (searchResult) {
      const count = Number(searchResult[1] ?? "0");
      const city = (searchResult[2] ?? "your city").replace(
        /\s+\(query_match_type=[^)]+\)$/,
        "",
      );
      const rawRows = searchResult[3] ?? "";
      if (count === 0) {
        const alternatives = rawRows.match(
          /Verified safe alternatives:\s*([^.]+)/i,
        )?.[1];
        const cuisines = rawRows.match(/Available cuisines:\s*([^.]+)/i)?.[1];
        if (alternatives) {
          return `I couldn't find an exact match in ${city}. Here are a few safe options: ${alternatives.trim()}. Would you like one of these?`;
        }
        if (cuisines && cuisines.trim().toLowerCase() !== "none") {
          return `I couldn't find an exact match in ${city}. Available cuisines include ${cuisines.trim()}. Would you like to try one of those?`;
        }
        return `I couldn't find a matching option in ${city}. Would you like to try a different cuisine or budget?`;
      }
      const cleaned = stripInternalDiagnostics(rawRows)
        .replace(/^Showing \d+\.\s*/i, "")
        .split(" | ")
        .map((part) => part.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join("; ");
      if (cleaned) {
        return `I found a few options in ${city}: ${cleaned}. Would you like me to add one to your cart?`;
      }
      return `I found ${count === 1 ? "one option" : `${count} options`} in ${city}. Would you like me to add one to your cart?`;
    }
    const cleaned = stripInternalDiagnostics(lastSearch.output_summary);
    return cleaned || "I couldn't find a matching option right now. Would you like to try another search?";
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
    return stripInternalDiagnostics(lastCart.output_summary);
  }

  const lastTool = toolCalls[toolCalls.length - 1];
  if (lastTool?.is_error) {
    return `I couldn't complete that request: ${stripInternalDiagnostics(lastTool.output_summary)}`;
  }
  if (lastTool) {
    return stripInternalDiagnostics(lastTool.output_summary) || BUSY_MESSAGE;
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
  priorMessages?: HistoryMessage[];
  currentTurnStartedAt: Date;
  previousAssistantMessage: string | null;
  recordedToolCalls: PersistedToolCall[];
  onToolCallEvent?: (record: PersistedToolCall) => void;
  onSuccessfulPreview?: (result: PreviewToolResult, callIndex: number) => void;
  onNamedRestaurantResult?: (
    matchType: "restaurant_name_exact" | "restaurant_name_partial" | "cuisine" | "dish" | "none",
    closestNames: string[],
  ) => void;
  now: () => Date;
}): ToolSet {
  const {
    db,
    userId,
    conversationId,
    gateState,
    currentUserMessage,
    priorMessages = [],
    currentTurnStartedAt,
    previousAssistantMessage,
    recordedToolCalls,
    onToolCallEvent,
    onSuccessfulPreview,
    onNamedRestaurantResult,
    now,
  } = params;

  let previewedInThisTurn = false;
  const addedDishIdsThisTurn = new Set<string>();
  const requestedQty = resolveRequestedQuantityFromHistory(
    currentUserMessage,
    priorMessages,
  );
  const namedRestaurant = extractNamedRestaurant(currentUserMessage);
  let namedRestaurantMatch:
    | "restaurant_name_exact"
    | "restaurant_name_partial"
    | "cuisine"
    | "dish"
    | "none"
    | null = null;
  let closestRestaurantNames: string[] = [];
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
        } else if (
          typedDef.name === "add_to_cart" &&
          isQuantityReference(currentUserMessage) &&
          (await getCart(db, userId)).items.length === 0
        ) {
          envelope = mapToolError(
            new AppError(
              409,
              "EMPTY_CART_QUANTITY_CLARIFICATION",
              `The cart is empty. Ask exactly one question: ${emptyCartQuantityQuestion(currentUserMessage)}`,
            ),
          );
        } else if (
          namedRestaurant &&
          isCartMutatingTool(typedDef.name) &&
          namedRestaurantMatch !== "restaurant_name_exact"
        ) {
          const closest =
            closestRestaurantNames.length > 0
              ? ` Closest names from search: ${closestRestaurantNames.join(", ")}.`
              : " Search returned no close restaurant names.";
          envelope = mapToolError(
            new AppError(
              404,
              "NAMED_RESTAURANT_NOT_FOUND",
              `The requested restaurant "${namedRestaurant}" was not found as an exact match. Do not change the cart.${closest} Ask the user which restaurant they want.`,
            ),
          );
        } else if (typedDef.name === "add_to_cart") {
          const parsedAdd = typedDef.inputSchema.safeParse(rawInput ?? {});
          if (!parsedAdd.success) {
            envelope = mapToolError(parsedAdd.error);
          } else {
            const args = parsedAdd.data as { dish_id: string; qty: number };
            if (addedDishIdsThisTurn.has(args.dish_id)) {
              const currentCart = await getCart(db, userId);
              const existingLine = currentCart.items.find(
                (item) => item.dish_id === args.dish_id,
              );
              const lineSummary = existingLine
                ? `x${existingLine.qty} ${existingLine.name} (₹${existingLine.line_total})`
                : args.dish_id;
              const duplicateEnvelope: Awaited<ReturnType<typeof runTwiggyTool>> = {
                content: [
                  {
                    type: "text",
                    text: `${lineSummary} is already in your cart this turn. Cart subtotal: ₹${currentCart.subtotal}.`,
                  },
                ],
                structuredContent: currentCart as unknown as Record<string, unknown>,
              };
              envelope = duplicateEnvelope;
            } else {
              const effectiveQty =
                requestedQty === null ? Math.min(args.qty, 1) : requestedQty;
              envelope = await runTwiggyTool(typedDef, db, userId, {
                ...args,
                qty: effectiveQty,
              });
              if (!envelope.isError) {
                addedDishIdsThisTurn.add(args.dish_id);
                gateState.pendingConfirmationId = null;
                gateState.pendingRequiresExtra = false;
                gateState.pendingExtraPrompted = false;
                gateState.pendingSetAt = null;
                await clearPendingConfirmation(db, userId, conversationId);
              }
            }
          }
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
            if (typedDef.name === "search_restaurants" && namedRestaurant) {
              const parsedSearchInput = typedDef.inputSchema.safeParse(
                rawInput ?? {},
              );
              const query =
                parsedSearchInput.success &&
                typeof parsedSearchInput.data === "object" &&
                parsedSearchInput.data !== null &&
                "query" in parsedSearchInput.data
                  ? parsedSearchInput.data.query
                  : undefined;
              const searchOutput = z
                .object({
                  query_match_type: z.enum([
                    "restaurant_name_exact",
                    "restaurant_name_partial",
                    "cuisine",
                    "dish",
                    "none",
                  ]),
                  restaurants: z.array(
                    z.object({ name: z.string() }).passthrough(),
                  ),
                  diagnostics: z
                    .object({
                      closest_restaurant_names: z.array(z.string()).default([]),
                    })
                    .passthrough()
                    .optional(),
                })
                .passthrough()
                .safeParse(envelope.structuredContent);
              if (searchOutput.success) {
                const searchIsForNamedRestaurant =
                  searchReferencesNamedRestaurant(query, namedRestaurant);
                const exactRequestedName = searchOutput.data.restaurants.some(
                  (restaurant) =>
                    normalizeRestaurantName(restaurant.name) ===
                    normalizeRestaurantName(namedRestaurant),
                );
                namedRestaurantMatch = exactRequestedName
                  ? "restaurant_name_exact"
                  : searchIsForNamedRestaurant &&
                      searchOutput.data.query_match_type !== "none"
                    ? "restaurant_name_partial"
                    : "none";
                closestRestaurantNames = searchIsForNamedRestaurant
                  ? [
                      ...new Set([
                        ...searchOutput.data.restaurants.map(
                          (restaurant) => restaurant.name,
                        ),
                        ...(searchOutput.data.diagnostics
                          ?.closest_restaurant_names ?? []),
                      ]),
                    ].slice(0, 3)
                  : [];
                onNamedRestaurantResult?.(
                  namedRestaurantMatch,
                  closestRestaurantNames,
                );
              }
            }
            if (typedDef.name === "preview_order") {
              const parsedPreview = previewToolResultSchema.safeParse(
                envelope.structuredContent,
              );
              if (!parsedPreview.success) {
                envelope = mapToolError(parsedPreview.error);
              } else {
                const sc = parsedPreview.data;
                onSuccessfulPreview?.(sc, recordedToolCalls.length);
                const setAt = now();
                previewedInThisTurn = true;
                gateState.pendingConfirmationId = sc.confirmation_id;
                gateState.pendingRequiresExtra =
                  sc.requires_extra_confirmation;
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
              }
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
  const cartAtTurnStart = await getCart(db, userId);
  const clarifyEmptyCartQuantity =
    isQuantityReference(message) && cartAtTurnStart.items.length === 0;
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

  // Vague-request gate: on the FIRST user turn of a conversation with an empty cart
  // and no pending confirmation, clarify directly in code with no LLM/tool calls.
  if (
    priorHistory.messages.length === 0 &&
    cartAtTurnStart.items.length === 0 &&
    !hasPriorPending &&
    !affirmative.isAffirmative
  ) {
    const cityVocab = await getCityCatalogVocabulary(db, profile.city);
    if (isVagueFirstTurnMessage(message, cityVocab)) {
      const assistantText = formatVagueClarificationQuestion(
        cityVocab.availableCuisines,
        isRomanizedHindi(message),
      );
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
          const textId = `txt_vague_${Date.now()}`;
          writer.write({
            type: "data-conversation",
            data: { conversationId: conversation.id },
          });
          writer.write({
            type: "data-provider",
            data: {
              provider: "deterministic",
              model: "vague-request-clarification",
              fallbackUsed: false,
            },
          });
          writer.write({ type: "text-start", id: textId });
          writer.write({ type: "text-delta", id: textId, delta: assistantText });
          writer.write({ type: "text-end", id: textId });

          await saveChatMessage(db, {
            conversationId: conversation.id,
            userId,
            role: "assistant",
            content: assistantText,
            toolCalls: null,
            provider: "deterministic",
            model: "vague-request-clarification",
          });

          resolveCompletion({
            assistantText,
            toolCalls: [],
            pendingConfirmationId: gateState.pendingConfirmationId,
            pendingRequiresExtra: gateState.pendingRequiresExtra,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            provider: "deterministic",
            model: "vague-request-clarification",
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
  }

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

  // Deterministic direct cart edit: execute explicit "only N X" / "make it N" / "remove X"
  // immediately when exactly one cart line matches (no confirmation question).
  const simpleEdit = parseSimpleCartEdit(message);
  if (enableFastPath && simpleEdit && cartAtTurnStart.items.length > 0) {
    const matchedLine = findSingleMatchingCartLine(
      cartAtTurnStart.items,
      simpleEdit.query,
    );
    if (matchedLine) {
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
            const updatedCart =
              simpleEdit.qty === 0
                ? await removeItem(db, userId, { dishId: matchedLine.dish_id })
                : await setQty(db, userId, {
                    dishId: matchedLine.dish_id,
                    qty: simpleEdit.qty,
                  });
            await clearPendingConfirmation(db, userId, conversation.id);
            gateState.pendingConfirmationId = null;
            gateState.pendingRequiresExtra = false;
            gateState.pendingExtraPrompted = false;
            gateState.pendingSetAt = null;

            assistantText =
              updatedCart.items.length === 0
                ? `Removed ${matchedLine.name}. Your cart is now empty (total ₹0).`
                : `Updated your cart: ${updatedCart.items.map((item) => `x${item.qty} ${item.name} — ₹${item.line_total}`).join("; ")}. New subtotal: ₹${updatedCart.subtotal} (ETA ${updatedCart.eta_minutes} min).`;

            toolRecord = {
              name: "update_cart_item",
              input: { dish_id: matchedLine.dish_id, quantity: simpleEdit.qty },
              output_summary: assistantText,
              duration_ms: Math.max(0, Date.now() - startedAt),
              is_error: false,
            };
          } catch (err) {
            const mapped = mapToolError(err);
            const errText = mapped.content[0]?.text ?? "Unable to update cart.";
            assistantText = `Could not update cart: ${errText}`;
            toolRecord = {
              name: "update_cart_item",
              input: { dish_id: matchedLine.dish_id, quantity: simpleEdit.qty },
              output_summary: errText,
              duration_ms: Math.max(0, Date.now() - startedAt),
              is_error: true,
            };
          }

          const textId = `txt_edit_${Date.now()}`;
          writer.write({ type: "data-tool-call", data: toolRecord });
          writer.write({
            type: "data-provider",
            data: {
              provider: "fast-path",
              model: "direct-cart-edit",
              fallbackUsed: false,
            },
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
            model: "direct-cart-edit",
          });

          resolveCompletion({
            assistantText,
            toolCalls: [toolRecord],
            pendingConfirmationId: gateState.pendingConfirmationId,
            pendingRequiresExtra: gateState.pendingRequiresExtra,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            provider: "fast-path",
            model: "direct-cart-edit",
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
  }

  // Deterministic preview-before-confirm: when user affirms with no pending confirmation
  // and a non-empty cart, run preview_order in code instead of letting the model search.
  if (
    enableFastPath &&
    !hasPriorPending &&
    affirmative.isAffirmative &&
    cartAtTurnStart.items.length > 0
  ) {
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
          const preview = await previewOrder(db, userId, { now: turnNow });
          gateState.pendingConfirmationId = preview.confirmation_id;
          gateState.pendingRequiresExtra = preview.requires_extra_confirmation;
          gateState.pendingExtraPrompted = false;
          gateState.pendingSetAt = turnNow;
          await setPendingConfirmation(
            db,
            userId,
            conversation.id,
            preview.confirmation_id,
            preview.requires_extra_confirmation,
            turnNow,
          );
          assistantText = renderOrderPreview(preview, message);
          if (preview.requires_extra_confirmation && isExtraConfirmationQuestion(assistantText)) {
            gateState.pendingExtraPrompted = true;
            await setPendingExtraPrompted(db, userId, conversation.id, true);
          }
          toolRecord = {
            name: "preview_order",
            input: {},
            output_summary: summarizePreview(preview),
            duration_ms: Math.max(0, Date.now() - startedAt),
            is_error: false,
          };
        } catch (err) {
          const mapped = mapToolError(err);
          const errText = mapped.content[0]?.text ?? "Unable to preview order.";
          assistantText = `Could not preview order: ${errText}`;
          toolRecord = {
            name: "preview_order",
            input: {},
            output_summary: errText,
            duration_ms: Math.max(0, Date.now() - startedAt),
            is_error: true,
          };
        }

        const textId = `txt_preview_${Date.now()}`;
        writer.write({ type: "data-tool-call", data: toolRecord });
        writer.write({
          type: "data-provider",
          data: {
            provider: "fast-path",
            model: "preview-before-confirm",
            fallbackUsed: false,
          },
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
          model: "preview-before-confirm",
        });

        resolveCompletion({
          assistantText,
          toolCalls: [toolRecord],
          pendingConfirmationId: gateState.pendingConfirmationId,
          pendingRequiresExtra: gateState.pendingRequiresExtra,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          provider: "fast-path",
          model: "preview-before-confirm",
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
    primaryModel = createLanguageModel(primaryConfig, options.providerFetch);
    primaryProvider = primaryConfig.provider;
    primaryModelId = primaryConfig.modelId;

    if (!fallbackModel) {
      const fbConfig = resolveFallbackLlmConfig(primaryConfig.provider);
      if (fbConfig) {
        fallbackModel = createLanguageModel(fbConfig, options.providerFetch);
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
  let lastSuccessfulPreview: {
    result: PreviewToolResult;
    callIndex: number;
  } | null = null;
  const namedRestaurant = extractNamedRestaurant(message);
  let namedRestaurantMatch:
    | "restaurant_name_exact"
    | "restaurant_name_partial"
    | "cuisine"
    | "dish"
    | "none"
    | null = null;
  let namedRestaurantClosestNames: string[] = [];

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
          priorMessages: priorHistory.messages,
          currentTurnStartedAt: turnNow,
          previousAssistantMessage,
          recordedToolCalls,
          onToolCallEvent: (record) => {
            writer.write({ type: "data-tool-call", data: record });
          },
          onSuccessfulPreview: (result, callIndex) => {
            lastSuccessfulPreview = { result, callIndex };
          },
          onNamedRestaurantResult: (matchType, closestNames) => {
            namedRestaurantMatch = matchType;
            namedRestaurantClosestNames = closestNames;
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
              if (options.evaluationMode) {
                throw new LlmProviderRequestError(streamErr);
              }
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
                if (options.evaluationMode) {
                  throw new LlmProviderRequestError(fallbackError);
                }
                console.warn(
                  `[genie] fallback provider failed (${fallbackError instanceof Error ? fallbackError.name : "unknown error"}); returning busy message.`,
                );
                activeProvider = "deterministic";
                activeModelId = "busy-fallback";
                skipModelRecovery = true;
              }
            }
          } else if (recordedToolCalls.length === 0) {
            if (options.evaluationMode) {
              throw new LlmProviderRequestError(streamErr);
            }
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
              if (options.evaluationMode) {
                throw new LlmProviderRequestError(recoverError);
              }
              console.warn(
                `[genie] final-text generation failed (${recoverError instanceof Error ? recoverError.name : "unknown error"}); using deterministic reply.`,
              );
            }
          }

          if (options.evaluationMode && !recovered) {
            throw new LlmProviderRequestError(
              new Error("No output generated after final-text recovery"),
            );
          }
          assistantText = recovered || buildDeterministicFallbackReply(recordedToolCalls);
          if (!recovered) {
            activeProvider = "deterministic";
            activeModelId = recordedToolCalls.length > 0
              ? "tool-summary"
              : "busy-fallback";
          }

        }

        const successfulPlaceOrder = recordedToolCalls.some(
          (call) => call.name === "place_order" && !call.is_error,
        );
        const lastCartMutationIndex = recordedToolCalls.reduce(
          (lastIndex, call, index) =>
            isCartMutatingTool(call.name) && !call.is_error
              ? index
              : lastIndex,
          -1,
        );
        const previewIsCurrent =
          lastSuccessfulPreview !== null &&
          lastSuccessfulPreview.callIndex > lastCartMutationIndex;
        let verifiedPreview = previewIsCurrent && lastSuccessfulPreview
          ? await hydrateToolPreview(db, userId, lastSuccessfulPreview.result)
          : null;

        const appendGeneratedPreview = async (): Promise<PreviewOrderResult | null> => {
          const cart = await getCart(db, userId);
          if (cart.items.length === 0) return null;
          const startedAt = Date.now();
          const maxTotal =
            lastSuccessfulPreview?.result.max_total ??
            parseRequestedMaxTotal(message);
          try {
            const preview = await previewOrder(db, userId, {
              ...(maxTotal !== undefined ? { maxTotal } : {}),
              now: options.now ?? new Date(),
            });
            const parsedSummary = previewToolResultSchema.parse({
              confirmation_id: preview.confirmation_id,
              expires_at: preview.expires_at,
              items: preview.items,
              total: preview.total,
              eta_minutes: preview.eta_minutes,
              max_total: preview.max_total,
              requires_extra_confirmation:
                preview.requires_extra_confirmation,
              reasons: preview.reasons,
            });
            const record: PersistedToolCall = {
              name: "preview_order",
              input: maxTotal !== undefined ? { max_total: maxTotal } : {},
              output_summary: summarizePreview(preview),
              duration_ms: Math.max(0, Date.now() - startedAt),
              is_error: false,
            };
            const setAt = options.now ?? new Date();
            gateState.pendingConfirmationId = preview.confirmation_id;
            gateState.pendingRequiresExtra =
              preview.requires_extra_confirmation;
            gateState.pendingExtraPrompted = false;
            gateState.pendingSetAt = setAt;
            await setPendingConfirmation(
              db,
              userId,
              conversation.id,
              preview.confirmation_id,
              preview.requires_extra_confirmation,
              setAt,
            );
            recordedToolCalls.push(record);
            writer.write({ type: "data-tool-call", data: record });
            lastSuccessfulPreview = {
              result: parsedSummary,
              callIndex: recordedToolCalls.length - 1,
            };
            return preview;
          } catch (error) {
            const mapped = mapToolError(error);
            const record: PersistedToolCall = {
              name: "preview_order",
              input: maxTotal !== undefined ? { max_total: maxTotal } : {},
              output_summary: mapped.content[0]?.text ?? "Preview failed.",
              duration_ms: Math.max(0, Date.now() - startedAt),
              is_error: true,
            };
            recordedToolCalls.push(record);
            writer.write({ type: "data-tool-call", data: record });
            console.warn(
              `[genie] code-verified preview failed (${record.output_summary}).`,
            );
            return null;
          }
        };

        const originalClaimedPreview = claimsOrderPreview(assistantText);
        const originalClaimedOrder = claimsOrderPlaced(assistantText);
        const hasSuccessfulCartMutation = recordedToolCalls.some(
          (call) => isCartMutatingTool(call.name) && !call.is_error,
        );
        if (
          !successfulPlaceOrder &&
          claimsCartMutation(assistantText) &&
          !hasSuccessfulCartMutation
        ) {
          let correctedText = "";
          try {
            const correction = streamText({
              model: activeModel,
              system:
                `${system}\nCorrection: do not claim that any cart or order action happened unless the tool record proves it. No tools are available. State only the actual cart state and ask at most one necessary question.`,
              messages: [
                ...modelMessages,
                { role: "assistant", content: assistantText },
                {
                  role: "user",
                  content:
                    "Correct the previous reply so it does not claim an unperformed cart or order change.",
                },
              ],
              maxRetries: 0,
              ...(fallbackUsed
                ? { maxOutputTokens: FALLBACK_MAX_OUTPUT_TOKENS }
                : {}),
            });
            const [corrected, correctionUsage] = await Promise.all([
              correction.text,
              Promise.resolve(correction.totalUsage).catch(() => undefined),
            ]);
            correctedText = (corrected ?? "").trim();
            inputTokens += correctionUsage?.inputTokens ?? 0;
            outputTokens += correctionUsage?.outputTokens ?? 0;
          } catch (error) {
            console.warn(
              `[genie] cart-claim correction failed (${error instanceof Error ? error.name : "unknown error"}); using verified cart state.`,
            );
          }

          if (
            correctedText &&
            !claimsCartMutation(correctedText) &&
            !claimsOrderPlaced(correctedText) &&
            !claimsOrderPreview(correctedText)
          ) {
            assistantText = correctedText;
          } else {
            assistantText = renderCartState(await getCart(db, userId), message);
            activeProvider = "deterministic";
            activeModelId = "verified-cart-state";
          }
        }

        const shouldShowPreview =
          !successfulPlaceOrder &&
          (Boolean(lastSuccessfulPreview) ||
            originalClaimedPreview ||
            originalClaimedOrder ||
            claimsOrderPreview(assistantText) ||
            claimsOrderPlaced(assistantText));
        if (shouldShowPreview) {
          verifiedPreview ??= await appendGeneratedPreview();
          if (verifiedPreview) {
            assistantText = renderOrderPreview(verifiedPreview, message);
          } else {
            assistantText = renderCartState(await getCart(db, userId), message);
          }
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
        if (clarifyEmptyCartQuantity) {
          assistantText = emptyCartQuantityQuestion(message);
          activeProvider = "deterministic";
          activeModelId = "quantity-clarification";
        }
        if (
          namedRestaurant &&
          namedRestaurantMatch !== null &&
          namedRestaurantMatch !== "restaurant_name_exact"
        ) {
          const closest =
            namedRestaurantClosestNames.length > 0
              ? namedRestaurantClosestNames.join(", ")
              : "no close restaurant names were found";
          assistantText = isRomanizedHindi(message)
            ? `"${namedRestaurant}" exact match nahi mila. Closest names: ${closest}. Aap kaunsa restaurant chahenge?`
            : `"${namedRestaurant}" was not found as an exact restaurant match. Closest names: ${closest}. Which restaurant would you like?`;
          activeProvider = "deterministic";
          activeModelId = "named-restaurant-clarification";
        }
        const textId = `txt_verified_${Date.now()}`;
        writer.write({ type: "text-start", id: textId });
        writer.write({ type: "text-delta", id: textId, delta: assistantText });
        writer.write({ type: "text-end", id: textId });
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
