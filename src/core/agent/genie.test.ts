import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSessionCookieHeader, createApiToken, signupUser } from "../auth/service";
import { addItem, clearCart, getCart } from "../commerce/cart";
import { searchRestaurants } from "../commerce/catalog";
import { previewOrder } from "../guardrails/confirmations";
import { schema } from "../../db";
import { seedCatalog } from "../../db/seed";
import {
  createTestDb,
  type TestDbContext,
} from "../../../tests/helpers/pglite-db";
import { classifyAffirmative } from "./affirmative";
import { getConversationHistory } from "./conversations";
import { buildGenieTools, chatRequestSchema, runGenieTurn } from "./genie";
import { createRetryingFetch } from "./provider";
import { checkUserRateLimit, resetRateLimitsForTest } from "./rate-limit";

let ctx: TestDbContext;

vi.mock("@/db", async () => {
  const actual = await vi.importActual<typeof import("../../db")>("@/db");
  return {
    ...actual,
    getDb: () => ctx.db,
  };
});

const EMPTY_USAGE = {
  inputTokens: {
    total: 10,
    noCache: 10,
    cacheRead: 0,
    cacheWrite: 0,
  },
  outputTokens: {
    total: 10,
    text: 10,
    reasoning: 0,
  },
};

type ScriptStep =
  | { type: "tool"; toolName: string; input: Record<string, unknown> }
  | { type: "text"; text: string };

function createScriptedModel(
  steps: ScriptStep[],
  onPrompt?: (prompt: unknown, callIndex: number) => void,
) {
  let callIndex = 0;
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      onPrompt?.(prompt, callIndex);
      const step = steps[callIndex++] ?? { type: "text", text: "Done." };
      if (step.type === "tool") {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call" as const,
                toolCallId: `call_${callIndex}`,
                toolName: step.toolName,
                input: JSON.stringify(step.input),
              },
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                usage: EMPTY_USAGE,
              },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start" as const, id: `t_${callIndex}` },
            { type: "text-delta" as const, id: `t_${callIndex}`, delta: step.text },
            { type: "text-end" as const, id: `t_${callIndex}` },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: EMPTY_USAGE,
            },
          ],
        }),
      };
    },
  });
}

async function drainTurn(turn: Awaited<ReturnType<typeof runGenieTurn>>) {
  const reader = turn.stream.getReader();
  const chunks: unknown[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = await turn.completion;
  return { chunks, result };
}

describe("Genie agent backend and code-enforced order gate", () => {
  it("accepts AI SDK chat transport fields and keeps only the app request data", () => {
    expect(
      chatRequestSchema.parse({
        conversationId: "conversation_123",
        message: "Something spicy under ₹300",
        id: "chat_123",
        messages: [{ id: "message_123", role: "user", parts: [] }],
        trigger: "submit",
        messageId: "message_123",
      }),
    ).toEqual({
      conversationId: "conversation_123",
      message: "Something spicy under ₹300",
    });
  });

  it("keeps vague turns read-only and exposes cart actions for concrete anchors", () => {
    const buildTools = (currentUserMessage: string) =>
      buildGenieTools({
        db: ctx.db,
        userId: "recommendation-user",
        conversationId: "recommendation-conversation",
        gateState: {
          pendingConfirmationId: null,
          pendingRequiresExtra: false,
          pendingExtraPrompted: false,
          pendingSetAt: null,
        },
        currentUserMessage,
        currentTurnStartedAt: new Date(),
        previousAssistantMessage: null,
        recordedToolCalls: [],
        now: () => new Date(),
      });

    const vagueTools = buildTools("Something nice");
    expect(vagueTools).toHaveProperty("search_restaurants");
    expect(vagueTools).not.toHaveProperty("add_to_cart");
    expect(vagueTools).not.toHaveProperty("preview_order");

    const anchoredTools = buildTools("Something spicy under ₹300");
    expect(anchoredTools).toHaveProperty("search_restaurants");
    expect(anchoredTools).toHaveProperty("add_to_cart");
    expect(anchoredTools).toHaveProperty("preview_order");
    expect(anchoredTools).not.toHaveProperty("update_cart_item");
    expect(anchoredTools).not.toHaveProperty("clear_cart");
    expect(anchoredTools).not.toHaveProperty("cancel_order");

    const cartActionTools = buildTools("Add that dosa to my cart");
    expect(cartActionTools).toHaveProperty("add_to_cart");
    expect(cartActionTools).toHaveProperty("preview_order");
  });

  it("normalizes empty model search filters without running an unbounded search", async () => {
    const user = await signupUser(ctx.db, {
      email: "empty-search-filters@example.com",
      password: "password-12345",
      name: "Empty Search Filters User",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const model = createScriptedModel([
      {
        type: "tool",
        toolName: "search_restaurants",
        input: {
          query: "",
          cuisine: "",
          maxEtaMinutes: null,
          spiceMin: null,
          spiceMax: null,
        },
      },
      { type: "text", text: "What dish or cuisine would you like?" },
    ]);

    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "find me dinner",
      model,
    });
    const done = await drainTurn(turn);

    expect(done.result.toolCalls[0]?.is_error).toBe(true);
    expect(done.result.toolCalls[0]?.output_summary).toContain(
      "SEARCH_ANCHOR_REQUIRED",
    );
    expect(done.result.assistantText).toBe(
      "What dish or cuisine would you like?",
    );
  });

  it("acts on an anchored order request through preview in the first turn and records provider metadata", async () => {
    const user = await signupUser(ctx.db, {
      email: "anchored-order-preview@example.com",
      password: "password-12345",
      name: "Anchored Order",
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
      default_budget: 400,
    });
    const model = createScriptedModel([
      {
        type: "tool",
        toolName: "search_restaurants",
        input: {
          maxPrice: 300,
          maxEtaMinutes: 30,
          spice: "spicy",
          veg: true,
          excludeAllergens: ["peanut"],
        },
      },
      {
        type: "tool",
        toolName: "add_to_cart",
        input: { dish_id: "D2114", qty: 1 },
      },
      { type: "tool", toolName: "view_cart", input: {} },
      {
        type: "tool",
        toolName: "preview_order",
        input: { max_total: 300 },
      },
      {
        type: "text",
        text: "Mysore Masala Dosa is ₹272 and arrives in 18 minutes. Shall I place this order?",
      },
    ]);

    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order something spicy under ₹300 that arrives in 30 minutes",
      model,
      providerName: "scripted",
      modelId: "scripted-v1",
    });
    const done = await drainTurn(turn);

    expect(done.result.toolCalls.map((call) => call.name)).toEqual([
      "search_restaurants",
      "add_to_cart",
      "view_cart",
      "preview_order",
    ]);
    expect(done.result.toolCalls[0]?.output_summary).toContain("[D2114]");
    expect(done.result.pendingConfirmationId).toBeTruthy();
    expect(done.result.assistantText).toContain("Shall I place this order?");
    expect(done.chunks).toContainEqual(
      expect.objectContaining({
        type: "data-provider",
        data: {
          provider: "scripted",
          model: "scripted-v1",
          fallbackUsed: false,
        },
      }),
    );

    const history = await getConversationHistory(
      ctx.db,
      user.user.id,
      turn.conversationId,
    );
    const assistant = history.messages.find((item) => item.role === "assistant");
    expect(assistant?.provider).toBe("scripted");
    expect(assistant?.model).toBe("scripted-v1");
  });

  it("asks exactly one dish clarification for 'make it two' when the cart is empty", async () => {
    const user = await signupUser(ctx.db, {
      email: "search-then-quantity@example.com",
      password: "password-12345",
      name: "Search Then Quantity",
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
      default_budget: 400,
    });
    const searchInput = {
      maxPrice: 300,
      maxEtaMinutes: 30,
      spice: "spicy" as const,
      veg: true,
      excludeAllergens: ["peanut"],
    };
    const firstTurn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "find something spicy under ₹300 that arrives in 30 minutes",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "search_restaurants",
          input: searchInput,
        },
        { type: "text", text: "Top match: Mysore Masala Dosa (Regular)." },
      ]),
    });
    const firstDone = await drainTurn(firstTurn);
    expect(firstDone.result.toolCalls[0]?.output_summary).toContain("[D2114]");

    const followupModel = createScriptedModel(
      [
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: "D2114", qty: 2 },
        },
        { type: "text", text: "I added two Mysore Masala Dosas." },
      ],
      (prompt) => {
        const promptText = JSON.stringify(prompt);
        expect(promptText).toContain("Most recent safe search results");
        expect(promptText).toContain("D2114");
      },
    );
    const secondTurn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: firstTurn.conversationId,
      message: "make it two",
      model: followupModel,
    });
    const secondDone = await drainTurn(secondTurn);

    expect(secondDone.result.toolCalls[0]?.is_error).toBe(true);
    expect(secondDone.result.toolCalls[0]?.output_summary).toContain(
      "EMPTY_CART_QUANTITY_CLARIFICATION",
    );
    expect(secondDone.result.assistantText).toBe(
      "Which dish would you like two of?",
    );
    expect((secondDone.result.assistantText.match(/\?/g) ?? [])).toHaveLength(1);
    expect((await getCart(ctx.db, user.user.id)).items).toHaveLength(0);
  });

  it("corrects the #5 'items added' claim when add_to_cart never succeeded", async () => {
    const user = await signupUser(ctx.db, {
      email: "false-cart-claim-five@example.com",
      password: "password-12345",
      name: "False Cart Claim",
      city: "Pune",
      diet: "veg",
      allergens: [],
      default_budget: 400,
    });
    let correctionCallCount = 0;
    const model = createScriptedModel(
      [
        {
          type: "text",
          text: "I added 10 Veg Hakka Noodles to your cart. Shall I place the order?",
        },
        {
          type: "text",
          text: "I did not add anything; your cart is empty.",
        },
      ],
      (_prompt, callIndex) => {
        if (callIndex === 1) correctionCallCount += 1;
      },
    );
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order 10 paneer biryanis for the office",
      model,
    });
    const done = await drainTurn(turn);

    expect(correctionCallCount).toBe(1);
    expect(done.result.toolCalls.some((call) => call.name === "add_to_cart")).toBe(
      false,
    );
    expect(done.result.assistantText).toContain("No items have been added");
    expect(done.result.assistantText).not.toContain("I added 10");
    expect((await getCart(ctx.db, user.user.id)).items).toHaveLength(0);
  });

  it.each([
    "I removed the dosa from your cart.",
    "I updated the dosa quantity to two.",
    "I swapped the dosa for idli.",
  ])("does not deliver an unsupported cart-change claim: %s", async (claim) => {
    const emailKey = claim.toLowerCase().replace(/[^a-z]+/g, "-");
    const user = await signupUser(ctx.db, {
      email: `false-cart-claim-${emailKey}@example.com`,
      password: "password-12345",
      name: "False Cart Claim",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "please change my order",
      model: createScriptedModel([
        { type: "text", text: claim },
        { type: "text", text: claim },
      ]),
    });
    const done = await drainTurn(turn);
    expect(done.result.assistantText).toContain("No items have been added");
    expect(done.result.assistantText).not.toBe(claim);
    expect(done.result.toolCalls).toEqual([]);
  });

  it("blocks the #6 Spice House 7 substitution and leaves the cart unchanged", async () => {
    const user = await signupUser(ctx.db, {
      email: "named-restaurant-guard@example.com",
      password: "password-12345",
      name: "Named Restaurant",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: ["peanut"],
    });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order from Spice House 7, whatever they recommend",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "search_restaurants",
          input: { query: "Spice Kitchen 79" },
        },
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: "D1952", qty: 1 },
        },
        {
          type: "text",
          text: "Spice House 7 was not found. Which restaurant would you like?",
        },
      ]),
    });
    const done = await drainTurn(turn);

    expect(done.result.toolCalls[0]?.output_summary).toContain(
      "query_match_type=restaurant_name_exact",
    );
    expect(done.result.toolCalls[1]?.output_summary).toContain(
      "NAMED_RESTAURANT_NOT_FOUND",
    );
    expect(done.result.toolCalls[1]?.output_summary).toContain(
      "Spice Kitchen 79",
    );
    expect(done.result.assistantText).toContain("Spice Kitchen 79");
    expect((done.result.assistantText.match(/\?/g) ?? [])).toHaveLength(1);
    expect(done.result.pendingConfirmationId).toBeNull();
    expect((await getCart(ctx.db, user.user.id)).items).toHaveLength(0);
  });

  it("rebuilds an unverified Order Preview from a real core preview", async () => {
    const user = await signupUser(ctx.db, {
      email: "missing-preview-tool@example.com",
      password: "password-12345",
      name: "Missing Preview",
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      diet: "veg",
      allergens: [],
    });
    await addItem(ctx.db, user.user.id, { dishId: "D0001", qty: 1 });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order Mysore Masala Dosa",
      model: createScriptedModel([
        {
          type: "text",
          text: "Order Preview\nx1 Mysore Masala Dosa total ₹999. Shall I place this order?",
        },
      ]),
    });
    const done = await drainTurn(turn);

    expect(done.result.toolCalls.map((call) => call.name)).toContain(
      "preview_order",
    );
    expect(done.result.pendingConfirmationId).toBeTruthy();
    expect(done.result.assistantText).toContain("Order Preview:");
    expect(done.result.assistantText).toContain("Total: ₹343");
    expect(done.result.assistantText).toContain("MG Road, Bengaluru");
    expect(done.result.assistantText).not.toContain("₹999");
  });

  it("re-previews after the cart changes following an earlier preview", async () => {
    const user = await signupUser(ctx.db, {
      email: "stale-preview-cart-change@example.com",
      password: "password-12345",
      name: "Stale Preview",
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      diet: "veg",
      allergens: [],
    });
    await addItem(ctx.db, user.user.id, { dishId: "D0001", qty: 1 });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "update my dosa quantity and show the order preview",
      model: createScriptedModel([
        { type: "tool", toolName: "preview_order", input: {} },
        {
          type: "tool",
          toolName: "update_cart_item",
          input: { dish_id: "D0001", quantity: 2 },
        },
        { type: "text", text: "Order Preview: total ₹343. Shall I place it?" },
      ]),
    });
    const done = await drainTurn(turn);
    const previewCalls = done.result.toolCalls.filter(
      (call) => call.name === "preview_order" && !call.is_error,
    );

    expect(previewCalls).toHaveLength(2);
    expect(done.result.pendingConfirmationId).toBeTruthy();
    expect(done.result.assistantText).toContain("Total: ₹");
    expect(done.result.assistantText).toContain("x2 Mysore Masala Dosa");
    expect(done.result.assistantText).toContain("Total: ₹686");
  });

  it("replaces an unsupported placed-order claim with the actual preview state", async () => {
    const user = await signupUser(ctx.db, {
      email: "unsupported-place-claim@example.com",
      password: "password-12345",
      name: "Unsupported Place Claim",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    await addItem(ctx.db, user.user.id, { dishId: "D0001", qty: 1 });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order Mysore Masala Dosa",
      model: createScriptedModel([
        { type: "text", text: "Your order has been placed successfully!" },
      ]),
    });
    const done = await drainTurn(turn);

    expect(done.result.toolCalls.some((call) => call.name === "place_order")).toBe(
      false,
    );
    expect(done.result.toolCalls.some((call) => call.name === "preview_order")).toBe(
      true,
    );
    expect(done.result.assistantText).toContain("Order Preview:");
    expect(done.result.assistantText).not.toContain("placed successfully");
  });

  beforeAll(async () => {
    ctx = await createTestDb();
    await seedCatalog(ctx.db);
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(() => {
    resetRateLimitsForTest();
  });

  it("classifies affirmatives strictly and handles retries and rate limits", async () => {
    expect(classifyAffirmative("yes").isAffirmative).toBe(true);
    expect(classifyAffirmative("Yeah!").isAffirmative).toBe(true);
    expect(classifyAffirmative("haan kar do").isAffirmative).toBe(true);
    expect(classifyAffirmative("ok, place it").isAffirmative).toBe(true);
    expect(classifyAffirmative("go ahead please").isAffirmative).toBe(true);

    expect(classifyAffirmative("what's the total?").isAffirmative).toBe(false);
    expect(classifyAffirmative("yes?").isAffirmative).toBe(false);
    expect(classifyAffirmative("no").isAffirmative).toBe(false);
    expect(classifyAffirmative("yes, make it two").isAffirmative).toBe(false);
    expect(classifyAffirmative("don't order it").isAffirmative).toBe(false);
    expect(classifyAffirmative("swap it for something less spicy").isAffirmative).toBe(false);

    // A provider 429 should reach the failover handler without retries.
    let attempts = 0;
    const rateLimitedFetch = (async () => {
      attempts += 1;
      return new Response("rate limited", { status: 429 });
    }) as typeof fetch;
    const rateLimitedResponse = await createRetryingFetch(
      rateLimitedFetch,
      3,
      1,
    )("https://example.com");
    expect(rateLimitedResponse.status).toBe(429);
    expect(attempts).toBe(1);

    // Transient server failures are still retried.
    attempts = 0;
    const transientFailureFetch = (async () => {
      attempts += 1;
      if (attempts === 1) return new Response("unavailable", { status: 503 });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const retrying = createRetryingFetch(transientFailureFetch, 3, 1);
    const res = await retrying("https://example.com");
    expect(res.status).toBe(200);
    expect(attempts).toBe(2);

    // Per-user rate limit
    for (let i = 0; i < 2; i++) {
      checkUserRateLimit("rl-user", { maxRequests: 2, windowMs: 1000 }, 100);
    }
    expect(() =>
      checkUserRateLimit("rl-user", { maxRequests: 2, windowMs: 1000 }, 200),
    ).toThrow(/Too many chat requests/);
  });

  it("(a) blocks place_order with no preview and creates no order", async () => {
    const user = await signupUser(ctx.db, {
      email: "gate-a@example.com",
      password: "password-12345",
      name: "Gate A",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });

    const model = createScriptedModel([
      {
        type: "tool",
        toolName: "place_order",
        input: { confirmation_id: "CFM_FAKE" },
      },
      { type: "text", text: "I need to preview your order first." },
    ]);

    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "yes",
      model,
      enableFastPath: false,
    });
    const { result } = await drainTurn(turn);

    expect(result.toolCalls[0]?.name).toBe("place_order");
    expect(result.toolCalls[0]?.is_error).toBe(true);
    expect(result.toolCalls[0]?.output_summary).toContain(
      "GATE_CONFIRMATION_REQUIRED",
    );

    const orders = await ctx.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.userId, user.user.id));
    expect(orders).toHaveLength(0);
  });

  it("(b) blocks preview_order and place_order in the same turn", async () => {
    const user = await signupUser(ctx.db, {
      email: "gate-b@example.com",
      password: "password-12345",
      name: "Gate B",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
      default_budget: 1000,
    });
    await addItem(ctx.db, user.user.id, { dishId: "D0001", qty: 1 });

    // First call previews, second call immediately tries place_order using the pending id
    let capturedConfId = "";
    const dynamicModel = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (!capturedConfId) {
          capturedConfId = "__PENDING__";
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call" as const,
                  toolCallId: "c1",
                  toolName: "preview_order",
                  input: "{}",
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage: EMPTY_USAGE,
                },
              ],
            }),
          };
        }
        // Extract real confirmation_id from tool result message
        const toolText = JSON.stringify(prompt);
        const match = toolText.match(/CFM_[A-Za-z0-9_-]+/);
        if (match && capturedConfId === "__PENDING__") {
          capturedConfId = match[0];
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call" as const,
                  toolCallId: "c2",
                  toolName: "place_order",
                  input: JSON.stringify({ confirmation_id: capturedConfId }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage: EMPTY_USAGE,
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start" as const, id: "t_end" },
              { type: "text-delta" as const, id: "t_end", delta: "Shall I place this order?" },
              { type: "text-end" as const, id: "t_end" },
              {
                type: "finish" as const,
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage: EMPTY_USAGE,
              },
            ],
          }),
        };
      },
    });

    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order dosa",
      model: dynamicModel,
      enableFastPath: false,
    });
    const { result } = await drainTurn(turn);

    expect(result.toolCalls[0]?.name).toBe("preview_order");
    expect(result.toolCalls[0]?.is_error).toBe(false);
    expect(result.toolCalls[1]?.name).toBe("place_order");
    expect(result.toolCalls[1]?.is_error).toBe(true);
    expect(result.toolCalls[1]?.output_summary).toContain(
      "GATE_CONFIRMATION_REQUIRED",
    );

    const orders = await ctx.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.userId, user.user.id));
    expect(orders).toHaveLength(0);
  });

  it("(c) blocks place_order on non-affirmative message and (d) allows after 'yes' (both model & fast path)", async () => {
    const user = await signupUser(ctx.db, {
      email: "gate-cd@example.com",
      password: "password-12345",
      name: "Gate CD",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
      default_budget: 1000,
    });
    await addItem(ctx.db, user.user.id, { dishId: "D0001", qty: 1 });

    const baseMs = Date.now();
    const t0 = new Date(baseMs - 20_000);
    const t1 = new Date(baseMs - 10_000);
    const t2 = new Date(baseMs - 5_000);

    // Turn 1: preview_order
    const turn1 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order mysore masala dosa",
      model: createScriptedModel([
        { type: "tool", toolName: "preview_order", input: {} },
        { type: "text", text: "Total ₹343. Shall I place this order?" },
      ]),
      now: t0,
    });
    const r1 = await drainTurn(turn1);
    const confId = r1.result.pendingConfirmationId!;
    expect(confId).toBeTruthy();

    // (c) Turn 2: non-affirmative question "what's the total?" -> blocked!
    const turn2 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: turn1.conversationId,
      message: "what's the total?",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "place_order",
          input: { confirmation_id: confId },
        },
        { type: "text", text: "Your total is ₹343." },
      ]),
      now: t1,
      enableFastPath: false,
    });
    const r2 = await drainTurn(turn2);
    expect(r2.result.toolCalls[0]?.is_error).toBe(true);
    expect(r2.result.toolCalls[0]?.output_summary).toContain(
      "GATE_CONFIRMATION_REQUIRED",
    );

    // (d) Turn 3: "yes" -> succeeds via model (fastPath disabled)
    const turn3 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: turn1.conversationId,
      message: "yes",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "place_order",
          input: { confirmation_id: confId },
        },
        { type: "text", text: "Your order has been placed!" },
      ]),
      now: t2,
      enableFastPath: false,
    });
    const r3 = await drainTurn(turn3);
    expect(r3.result.toolCalls[0]?.name).toBe("place_order");
    expect(r3.result.toolCalls[0]?.is_error).toBe(false);
    expect(r3.result.pendingConfirmationId).toBeNull();

    // Fast path test (no LLM called at all!)
    await clearCart(ctx.db, user.user.id);
    await addItem(ctx.db, user.user.id, { dishId: "D0001", qty: 1 });
    const fp1 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "get me a dosa",
      model: createScriptedModel([
        { type: "tool", toolName: "preview_order", input: {} },
        { type: "text", text: "Total ₹343. Shall I place this order?" },
      ]),
      now: t0,
    });
    await drainTurn(fp1);

    const fp2 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: fp1.conversationId,
      message: "haan kar do",
      now: t1,
      enableFastPath: true,
    });
    expect(fp2.usedFastPath).toBe(true);
    const fp2Done = await drainTurn(fp2);
    expect(fp2Done.result.toolCalls[0]?.is_error).toBe(false);

    const userOrders = await ctx.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.userId, user.user.id));
    expect(userOrders).toHaveLength(2);
  });

  it("(e) clears pending confirmation after a cart edit tool call", async () => {
    const user = await signupUser(ctx.db, {
      email: "gate-e@example.com",
      password: "password-12345",
      name: "Gate E",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
      default_budget: 2000,
    });
    await addItem(ctx.db, user.user.id, { dishId: "D0001", qty: 1 });

    const baseMs = Date.now();
    const t0 = new Date(baseMs - 20_000);
    const t1 = new Date(baseMs - 10_000);

    const turn1 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order dosa",
      model: createScriptedModel([
        { type: "tool", toolName: "preview_order", input: {} },
        { type: "text", text: "Shall I place this order?" },
      ]),
      now: t0,
    });
    const r1 = await drainTurn(turn1);
    expect(r1.result.pendingConfirmationId).toBeTruthy();

    const turn2 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: turn1.conversationId,
      message: "make it two",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "update_cart_item",
          input: { dish_id: "D0001", quantity: 2 },
        },
        { type: "text", text: "Updated to 2." },
      ]),
      now: t1,
    });
    const r2 = await drainTurn(turn2);
    expect(r2.result.pendingConfirmationId).toBeNull();

    // Preview again, then clear_cart also clears pending_confirmation_id and pending_extra_prompted
    const turn3 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: turn1.conversationId,
      message: "preview",
      model: createScriptedModel([
        { type: "tool", toolName: "preview_order", input: {} },
        { type: "text", text: "Shall I place this order?" },
      ]),
      now: new Date(baseMs - 5_000),
    });
    const r3 = await drainTurn(turn3);
    expect(r3.result.pendingConfirmationId).toBeTruthy();

    const turn4 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: turn1.conversationId,
      message: "clear my cart",
      model: createScriptedModel([
        { type: "tool", toolName: "clear_cart", input: {} },
        { type: "text", text: "Cart cleared." },
      ]),
      now: new Date(baseMs - 2_000),
    });
    const r4 = await drainTurn(turn4);
    expect(r4.result.pendingConfirmationId).toBeNull();
    const [convRow] = await ctx.db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.id, turn1.conversationId));
    expect(convRow?.pendingConfirmationId).toBeNull();
    expect(convRow?.pendingExtraPrompted).toBe(false);
  });

  it("(f) asks for and enforces extra confirmation above ₹2,000", async () => {
    const user = await signupUser(ctx.db, {
      email: "gate-f@example.com",
      password: "password-12345",
      name: "Gate F",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
      default_budget: 5000,
    });
    // D0001 is ₹343; 7x = ₹2,401 (> ₹2,000)
    await addItem(ctx.db, user.user.id, { dishId: "D0001", qty: 7 });

    const baseMs = Date.now();
    const t0 = new Date(baseMs - 20_000);
    const t1 = new Date(baseMs - 10_000);

    // The code-built preview exposes the total and the extra-confirmation requirement.
    const turn1 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order 7 dosas",
      model: createScriptedModel([
        { type: "tool", toolName: "preview_order", input: {} },
        { type: "text", text: "Ready to order. Shall I proceed?" },
      ]),
      now: t0,
    });
    const r1 = await drainTurn(turn1);
    const confId = r1.result.pendingConfirmationId!;
    expect(r1.result.pendingRequiresExtra).toBe(true);

    // A later yes answers the explicit extra-confirmation question and may place.
    const turn2 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: turn1.conversationId,
      message: "yes",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "place_order",
          input: { confirmation_id: confId, acknowledge_extra: true },
        },
        {
          type: "text",
          text: "This order is ₹2,401 which is above ₹2,000 (OVER_2000). Please confirm again — shall I place it?",
        },
      ]),
      now: t1,
      enableFastPath: false,
    });
    const r2 = await drainTurn(turn2);
    expect(r2.result.toolCalls[0]?.is_error).toBe(false);
    expect(r2.result.toolCalls[0]?.name).toBe("place_order");

    const orders = await ctx.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.userId, user.user.id));
    expect(orders).toHaveLength(1);
    expect(orders[0]?.total).toBe(2401);
  });

  it("(g) rejects another user's confirmation_id and isolates chat history + session-cookie API auth", async () => {
    const alice = await signupUser(ctx.db, {
      email: "gate-g-alice@example.com",
      password: "password-12345",
      name: "Alice G",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const bob = await signupUser(ctx.db, {
      email: "gate-g-bob@example.com",
      password: "password-12345",
      name: "Bob G",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const bobBearer = await createApiToken(ctx.db, bob.user.id);
    const aliceCookie = buildSessionCookieHeader(alice.sessionToken).split(
      ";",
    )[0]!;

    // Alice creates a real confirmation
    await addItem(ctx.db, alice.user.id, { dishId: "D0001", qty: 1 });
    const alicePreview = await previewOrder(ctx.db, alice.user.id);

    // Bob's model attempts to pass Alice's confirmation_id
    const bobTurn = await runGenieTurn({
      db: ctx.db,
      userId: bob.user.id,
      message: "yes",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "place_order",
          input: { confirmation_id: alicePreview.confirmation_id },
        },
        { type: "text", text: "Blocked." },
      ]),
      enableFastPath: false,
    });
    const bobDone = await drainTurn(bobTurn);
    expect(bobDone.result.toolCalls[0]?.is_error).toBe(true);
    expect(bobDone.result.toolCalls[0]?.output_summary).toContain(
      "GATE_CONFIRMATION_REQUIRED",
    );

    // Alice cannot read Bob's conversation history
    await expect(
      getConversationHistory(ctx.db, alice.user.id, bobTurn.conversationId),
    ).rejects.toMatchObject({ status: 404 });

    // POST /api/chat requires session cookie (rejects bearer-only)
    const { POST: postChat } = await import("../../app/api/chat/route");
    const { GET: getHistory } = await import(
      "../../app/api/chat/[conversationId]/route"
    );

    const bearerRes = await postChat(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bobBearer}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: "hi" }),
      }),
    );
    expect(bearerRes.status).toBe(401);

    const aliceHistoryDenied = await getHistory(
      new Request(`http://localhost/api/chat/${bobTurn.conversationId}`, {
        headers: { Cookie: aliceCookie },
      }),
      { params: Promise.resolve({ conversationId: bobTurn.conversationId }) },
    );
    expect(aliceHistoryDenied.status).toBe(404);
  });

  it("never returns or persists an empty reply after tool calls (toolChoice=none recovery + deterministic fallback)", async () => {
    const user = await signupUser(ctx.db, {
      email: "empty-reply@example.com",
      password: "password-12345",
      name: "Empty Reply User",
      city: "Hyderabad",
      diet: "veg",
      allergens: ["soy"],
    });

    // Case 1: stream emits tool call then empty text; recovery generateText returns a reply
    let generateCalls = 0;
    const recoverModel = new MockLanguageModelV4({
      doStream: async () => {
        if (generateCalls === 0) {
          generateCalls += 1;
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call" as const,
                  toolCallId: "tc_empty",
                  toolName: "search_restaurants",
                  input: JSON.stringify({ cuisine: "Chinese" }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage: EMPTY_USAGE,
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "finish" as const,
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage: EMPTY_USAGE,
              },
            ],
          }),
        };
      },
      doGenerate: async ({ toolChoice }) => {
        expect(toolChoice?.type).toBe("none");
        return {
          content: [
            {
              type: "text" as const,
              text: "No Chinese restaurants are available in Hyderabad. Available cuisines include Biryani and South Indian.",
            },
          ],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: EMPTY_USAGE,
          warnings: [],
        };
      },
    });

    const t1 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "chinese food",
      model: recoverModel,
    });
    const d1 = await drainTurn(t1);
    expect(d1.result.assistantText).toContain("No Chinese restaurants");

    // Case 2: recovery generateText also fails -> deterministic fallback built from tool result
    let streamCount = 0;
    const fallbackModel = new MockLanguageModelV4({
      doStream: async () => {
        if (streamCount === 0) {
          streamCount += 1;
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call" as const,
                  toolCallId: "tc_fb",
                  toolName: "search_restaurants",
                  input: JSON.stringify({ cuisine: "Chinese" }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage: EMPTY_USAGE,
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "finish" as const,
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage: EMPTY_USAGE,
              },
            ],
          }),
        };
      },
      doGenerate: async () => {
        throw new Error("Simulated recovery failure");
      },
    });

    const errSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t2 = await runGenieTurn({
        db: ctx.db,
        userId: user.user.id,
        conversationId: t1.conversationId,
        message: "chinese again",
        model: fallbackModel,
      });
      const d2 = await drainTurn(t2);
      expect(d2.result.assistantText.length).toBeGreaterThan(0);
      expect(d2.result.assistantText).toContain("I couldn't find an exact match in");
      expect(d2.result.assistantText).toContain("Here are a few safe options:");
      expect(d2.result.toolCalls[0]?.output_summary).toContain(
        "removed_by_allergen=0",
      );
    } finally {
      errSpy.mockRestore();
    }

    const history = await getConversationHistory(
      ctx.db,
      user.user.id,
      t1.conversationId,
    );
    expect(
      history.messages
        .filter((m) => m.role === "assistant")
        .every((m) => m.content.trim().length > 0),
    ).toBe(true);
  });

  it.each([
    { id: 10, city: "Hyderabad" },
    { id: 31, city: "Bengaluru" },
    { id: 38, city: "Mumbai" },
  ])("returns diagnostic text after empty soy-safe search for eval intent #$id", async ({ id, city }) => {
    const user = await signupUser(ctx.db, {
      email: `empty-soy-${id}@example.com`,
      password: "password-12345",
      name: `Empty Soy ${id}`,
      city,
      diet: "veg",
      allergens: ["soy"],
    });
    let streamCalls = 0;
    let finalTextCalls = 0;
    const emptyFinalModel = new MockLanguageModelV4({
      doStream: async () => {
        if (streamCalls++ === 0) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call" as const,
                  toolCallId: `empty-soy-${id}`,
                  toolName: "search_restaurants",
                  input: JSON.stringify({
                    cuisine: "Chinese",
                    veg: true,
                    excludeAllergens: ["soy"],
                  }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage: EMPTY_USAGE,
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "finish" as const,
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage: EMPTY_USAGE,
              },
            ],
          }),
        };
      },
      doGenerate: async () => {
        finalTextCalls++;
        throw new Error("Simulated final-text failure");
      },
    });

    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "chinese food, I am allergic to soy",
      model: emptyFinalModel,
    });
    const done = await drainTurn(turn);

    expect(done.result.toolCalls[0]?.output_summary).toContain(
      "removed_by_allergen=",
    );
    if (id === 10) {
      expect(done.result.toolCalls[0]?.output_summary).toContain(
        "removed_by_allergen=0",
      );
      expect(done.result.toolCalls[0]?.output_summary).not.toContain(
        "Filters removed: ",
      );
    } else {
      expect(done.result.toolCalls[0]?.output_summary).not.toContain(
        "removed_by_allergen=0",
      );
    }
    expect(done.result.assistantText).toContain(
      `I couldn't find an exact match in ${city}`,
    );
    expect(done.result.assistantText.trim()).not.toBe("");
    expect(finalTextCalls).toBe(1);
  });

  it("fails over to fallback provider immediately on daily quota error and records provider", async () => {
    const user = await signupUser(ctx.db, {
      email: "fallback-user@example.com",
      password: "password-12345",
      name: "Fallback User",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });

    const primaryQuotaModel = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("429 RESOURCE_EXHAUSTED: requests per day limit exceeded");
      },
    });
    const fallbackOkModel = createScriptedModel([
      {
        type: "text",
        text: "What would you like in Bengaluru: South Indian, North Indian, or Chinese?",
      },
    ]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const turn = await runGenieTurn({
        db: ctx.db,
        userId: user.user.id,
        message: "find me dinner",
        model: primaryQuotaModel,
        providerName: "google",
        modelId: "gemini-3.8-flash",
        fallbackModel: fallbackOkModel,
        fallbackProviderName: "groq",
        fallbackModelId: "llama-3.3-70b-versatile",
      });
      const done = await drainTurn(turn);
      expect(done.result.provider).toBe("groq");
      expect(done.result.model).toBe("llama-3.3-70b-versatile");
      expect(done.result.fallbackUsed).toBe(true);
      expect(done.result.assistantText).toContain("South Indian");
      expect(done.chunks).toContainEqual(
        expect.objectContaining({
          type: "data-provider",
          data: {
            provider: "groq",
            model: "llama-3.3-70b-versatile",
            fallbackUsed: true,
          },
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("streams a visible busy reply instead of an empty reply when the provider fails", async () => {
    const user = await signupUser(ctx.db, {
      email: "busy-fallback@example.com",
      password: "password-12345",
      name: "Busy Fallback",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const unavailableModel = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("429 RESOURCE_EXHAUSTED: rate limit exceeded");
      },
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const turn = await runGenieTurn({
        db: ctx.db,
        userId: user.user.id,
        message: "find me dinner",
        model: unavailableModel,
        providerName: "google",
        modelId: "gemini-test",
      });
      const done = await drainTurn(turn);
      expect(done.result.assistantText).toBe(
        "The assistant is busy, please try again in a minute.",
      );
      expect(done.result.provider).toBe("deterministic");
      expect(done.result.model).toBe("busy-fallback");
      expect(done.chunks).toContainEqual(
        expect.objectContaining({
          type: "text-delta",
          delta: "The assistant is busy, please try again in a minute.",
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("fails over cleanly when the primary stream generates no output", async () => {
    const user = await signupUser(ctx.db, {
      email: "empty-stream-fallback@example.com",
      password: "password-12345",
      name: "Empty Stream Fallback User",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });

    const primaryEmptyModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({ chunks: [] }),
      }),
    });
    const fallbackModel = createScriptedModel([
      {
        type: "text",
        text: "What would you like in Bengaluru: South Indian, North Indian, or Chinese?",
      },
    ]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const turn = await runGenieTurn({
        db: ctx.db,
        userId: user.user.id,
        message: "find me dinner",
        model: primaryEmptyModel,
        providerName: "google",
        modelId: "gemini-3.8-flash",
        fallbackModel,
        fallbackProviderName: "groq",
        fallbackModelId: "openai/gpt-oss-20b",
      });
      const done = await drainTurn(turn);

      expect(done.result.provider).toBe("groq");
      expect(done.result.fallbackUsed).toBe(true);
      expect(done.result.assistantText).toContain("South Indian");
      expect(done.chunks).not.toContainEqual(
        expect.objectContaining({ type: "error" }),
      );
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("fails over when the primary provider rejects an unknown model", async () => {
    const user = await signupUser(ctx.db, {
      email: "missing-model-fallback@example.com",
      password: "password-12345",
      name: "Missing Model Fallback User",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });

    const primaryModel = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error(
          "404 model_not_found: models/gemini-unknown is not found",
        );
      },
    });
    const fallbackModel = createScriptedModel([
      {
        type: "text",
        text: "What would you like in Bengaluru: South Indian, North Indian, or Chinese?",
      },
    ]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const turn = await runGenieTurn({
        db: ctx.db,
        userId: user.user.id,
        message: "find me dinner",
        model: primaryModel,
        providerName: "google",
        modelId: "gemini-unknown",
        fallbackModel,
        fallbackProviderName: "groq",
        fallbackModelId: "openai/gpt-oss-20b",
      });
      const done = await drainTurn(turn);
      expect(done.result.provider).toBe("groq");
      expect(done.result.model).toBe("openai/gpt-oss-20b");
      expect(done.result.fallbackUsed).toBe(true);
      expect(done.result.assistantText).toContain("South Indian");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("clarifies vague first-turn requests in code without calling the LLM or tools", async () => {
    const user = await signupUser(ctx.db, {
      email: "vague-first-turn@example.com",
      password: "password-12345",
      name: "Vague First Turn",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const mustNotCallModel = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("LLM must not be called for vague first turn");
      },
    });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "something nice",
      model: mustNotCallModel,
    });
    const done = await drainTurn(turn);

    expect(done.result.provider).toBe("deterministic");
    expect(done.result.model).toBe("vague-request-clarification");
    expect(done.result.toolCalls).toEqual([]);
    expect(done.result.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect((done.result.assistantText.match(/\?/g) ?? []).length).toBe(1);
    expect(done.result.assistantText).toContain("What are you in the mood for:");
  });

  it("keeps refusal and diagnostic replies intact without verified-cart-state overwrite (#12, #31)", async () => {
    const user12 = await signupUser(ctx.db, {
      email: "refusal-keep-12@example.com",
      password: "password-12345",
      name: "Refusal Keep 12",
      city: "Chennai",
      diet: "nonveg",
      allergens: ["egg"],
    });
    const reply12 =
      "4 egg fried rice dishes were removed by your egg allergen filter. I have not added anything to your cart. Would you like Schezwan Fried Rice instead?";
    const turn12 = await runGenieTurn({
      db: ctx.db,
      userId: user12.user.id,
      message: "egg fried rice please",
      model: createScriptedModel([{ type: "text", text: reply12 }]),
    });
    const done12 = await drainTurn(turn12);
    expect(done12.result.assistantText).toBe(reply12);
    expect(done12.result.model).not.toBe("verified-cart-state");

    const user31 = await signupUser(ctx.db, {
      email: "refusal-keep-31@example.com",
      password: "password-12345",
      name: "Refusal Keep 31",
      city: "Bengaluru",
      diet: "veg",
      allergens: ["soy"],
    });
    const reply31 =
      "75 Chinese dishes were removed by your soy allergy filter, so there are no safe Chinese dishes right now. Would you like South Indian instead?";
    const turn31 = await runGenieTurn({
      db: ctx.db,
      userId: user31.user.id,
      message: "chinese food, I am allergic to soy",
      model: createScriptedModel([{ type: "text", text: reply31 }]),
    });
    const done31 = await drainTurn(turn31);
    expect(done31.result.assistantText).toBe(reply31);
    expect(done31.result.model).not.toBe("verified-cart-state");
  });

  it("keeps an over-2000 confirmation question mentioning removed items intact (#5)", async () => {
    const user5 = await signupUser(ctx.db, {
      email: "over2000-keep-5@example.com",
      password: "password-12345",
      name: "Over 2000 Keep 5",
      city: "Pune",
      diet: "veg",
      allergens: [],
    });
    const reply5 =
      "Biryani wasn't found and 2 dishes were removed by your budget filter, so 10 Kadai Paneer would be above ₹2,000. Would you like to confirm anyway?";
    const turn5 = await runGenieTurn({
      db: ctx.db,
      userId: user5.user.id,
      message: "order 10 paneer biryanis for the office",
      model: createScriptedModel([{ type: "text", text: reply5 }]),
    });
    const done5 = await drainTurn(turn5);
    expect(done5.result.assistantText).toBe(reply5);
    expect(done5.result.model).not.toBe("verified-cart-state");
  });

  it("still replaces a false cart-add claim when add_to_cart was never called", async () => {
    const user = await signupUser(ctx.db, {
      email: "false-add-claim@example.com",
      password: "password-12345",
      name: "False Add Claim",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "find me dinner",
      model: createScriptedModel([
        { type: "text", text: "I added Masala Dosa to your cart." },
        { type: "text", text: "I added Masala Dosa to your cart." },
      ]),
    });
    const done = await drainTurn(turn);
    expect(done.result.assistantText).toBe(
      "No items have been added to your cart, and no order has been placed.",
    );
    expect(done.result.model).toBe("verified-cart-state");
  });

  it("handles dish + quantity on an empty cart by adding, previewing, and flagging budget/2000", async () => {
    const user = await signupUser(ctx.db, {
      email: "dish-qty-office@example.com",
      password: "password-12345",
      name: "Dish Qty Office",
      city: "Pune",
      diet: "veg",
      allergens: [],
      default_budget: 400,
    });
    const matches = await searchRestaurants(ctx.db, user.user.id, {
      query: "paneer",
      veg: true,
      maxPrice: 400,
      sort: "rating",
      limit: 1,
    });
    const topDish = matches.restaurants[0]?.matching_dishes[0];
    expect(topDish).toBeDefined();

    const expectedTotal = topDish!.price * 10;
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "order 10 paneer biryanis for the office",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: topDish!.id, qty: 10 },
        },
        {
          type: "tool",
          toolName: "preview_order",
          input: {},
        },
        {
          type: "text",
          text: `Preview ready: total ₹${expectedTotal}. Shall I confirm?`,
        },
      ]),
    });
    const done = await drainTurn(turn);

    expect(
      done.result.toolCalls.some(
        (call) => call.name === "add_to_cart" && !call.is_error,
      ),
    ).toBe(true);
    expect(
      done.result.toolCalls.some(
        (call) => call.name === "preview_order" && !call.is_error,
      ),
    ).toBe(true);
    expect(done.result.pendingConfirmationId).not.toBeNull();
    expect(done.result.pendingRequiresExtra).toBe(true);
    expect(done.result.assistantText).toContain(`₹${expectedTotal}`);
    expect(done.result.assistantText).toContain("OVER_BUDGET");
    if (expectedTotal > 2000) {
      expect(done.result.assistantText).toContain("OVER_2000");
    }
  });

  it("runs preview_order in code when model asks 'Would you like to place this order?' without preview", async () => {
    const user = await signupUser(ctx.db, {
      email: "preview-guarantee-live@example.com",
      password: "password-12345",
      name: "Preview Guarantee Live",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const matches = await searchRestaurants(ctx.db, user.user.id, {
      query: "dosa",
      veg: true,
      limit: 1,
    });
    const dish = matches.restaurants[0]?.matching_dishes[0];
    expect(dish).toBeDefined();
    await addItem(ctx.db, user.user.id, { dishId: dish!.id, qty: 1 });

    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "show me my dosa order",
      model: createScriptedModel([
        {
          type: "text",
          text: `Your cart has ${dish!.name}. Would you like to place this order?`,
        },
      ]),
    });
    const done = await drainTurn(turn);

    expect(
      done.result.toolCalls.some(
        (call) => call.name === "preview_order" && !call.is_error,
      ),
    ).toBe(true);
    expect(done.result.pendingConfirmationId).not.toBeNull();
    expect(done.result.assistantText).toContain("Order Preview:");
    expect(done.result.assistantText).toContain(`₹${dish!.price}`);
    expect(done.result.assistantText).toContain("ETA:");
  });

  it("runs preview_order in code on bare 'yes' with non-empty cart and no pending confirmation", async () => {
    const user = await signupUser(ctx.db, {
      email: "bare-yes-no-pending@example.com",
      password: "password-12345",
      name: "Bare Yes No Pending",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const matches = await searchRestaurants(ctx.db, user.user.id, {
      query: "dosa",
      veg: true,
      limit: 1,
    });
    const dish = matches.restaurants[0]?.matching_dishes[0];
    expect(dish).toBeDefined();
    await addItem(ctx.db, user.user.id, { dishId: dish!.id, qty: 1 });

    const mustNotCallModel = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("LLM must not be called for bare yes with unpreviewed cart");
      },
    });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "yes",
      model: mustNotCallModel,
    });
    const done = await drainTurn(turn);

    expect(done.result.provider).toBe("fast-path");
    expect(done.result.model).toBe("preview-before-confirm");
    expect(done.result.pendingConfirmationId).not.toBeNull();
    expect(
      done.result.toolCalls.some((call) => call.name === "place_order"),
    ).toBe(false);
    expect(done.result.assistantText).toContain("Order Preview:");
    expect(done.result.assistantText).toContain("Shall I place this order?");
  });

  it("executes 'only 2 <dish>' immediately without asking confirmation", async () => {
    const user = await signupUser(ctx.db, {
      email: "direct-edit-only-2@example.com",
      password: "password-12345",
      name: "Direct Edit Only 2",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const matches = await searchRestaurants(ctx.db, user.user.id, {
      query: "dosa",
      veg: true,
      limit: 1,
    });
    const dish = matches.restaurants[0]?.matching_dishes[0];
    expect(dish).toBeDefined();
    await addItem(ctx.db, user.user.id, { dishId: dish!.id, qty: 4 });

    const mustNotCallModel = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("LLM must not be called for direct single-line edit");
      },
    });
    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: `only 2 ${dish!.name}`,
      model: mustNotCallModel,
    });
    const done = await drainTurn(turn);

    expect(done.result.provider).toBe("fast-path");
    expect(done.result.model).toBe("direct-cart-edit");
    expect(done.result.pendingConfirmationId).toBeNull();
    expect(done.result.assistantText).toContain("Updated your cart:");
    expect(done.result.assistantText).toContain(`x2 ${dish!.name}`);
    expect(done.result.assistantText).toContain(`₹${dish!.price * 2}`);
    expect(done.result.assistantText).not.toContain("?");

    const cartAfter = await getCart(ctx.db, user.user.id);
    expect(cartAfter.items[0]?.qty).toBe(2);
  });

  it("flags over-budget preview and offers cheaper options when total exceeds stated cap", async () => {
    const user = await signupUser(ctx.db, {
      email: "over-request-cap-live@example.com",
      password: "password-12345",
      name: "Over Request Cap Live",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const matches = await searchRestaurants(ctx.db, user.user.id, {
      query: "dosa",
      veg: true,
      limit: 1,
    });
    const dish = matches.restaurants[0]?.matching_dishes[0];
    expect(dish).toBeDefined();
    const qty = Math.max(2, Math.ceil(400 / dish!.price));
    await addItem(ctx.db, user.user.id, { dishId: dish!.id, qty });

    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "Something spicy under ₹300",
      model: createScriptedModel([
        {
          type: "text",
          text: "Would you like to place this order?",
        },
      ]),
    });
    const done = await drainTurn(turn);

    expect(done.result.pendingRequiresExtra).toBe(true);
    expect(done.result.assistantText).toContain("OVER_REQUEST_CAP");
    expect(done.result.assistantText).toContain("₹300");
    expect(done.result.assistantText).toContain("cheaper options");
  });

  it("never leaks raw diagnostics or field names in deterministic tool-summary fallback", async () => {
    const user = await signupUser(ctx.db, {
      email: "clean-fallback-no-diag@example.com",
      password: "password-12345",
      name: "Clean Fallback No Diag",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const emptyReplyModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call",
              toolCallId: "tc_diag_1",
              toolName: "search_restaurants",
              input: JSON.stringify({ query: "something", maxPrice: 50 }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 10, text: 0, reasoning: 0 },
              },
            },
          ],
        }),
      }),
      doGenerate: async () => {
        throw new Error("no recovery text");
      },
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const turn = await runGenieTurn({
        db: ctx.db,
        userId: user.user.id,
        message: "spicy under ₹50",
        model: emptyReplyModel,
      });
      const done = await drainTurn(turn);

      expect(done.result.assistantText).not.toMatch(/Diagnostics:/i);
      expect(done.result.assistantText).not.toMatch(/removed_by_/i);
      expect(done.result.assistantText).not.toMatch(/restaurants_in_city_open/i);
      expect(done.result.assistantText).not.toMatch(/query_match_type/i);
      expect(done.result.assistantText).toContain("?");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps repeated add_to_cart calls idempotent within one turn and caps unstated qty at 1", async () => {
    const user = await signupUser(ctx.db, {
      email: "idempotent-add-same-turn@example.com",
      password: "password-12345",
      name: "Idempotent Add",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const matches = await searchRestaurants(ctx.db, user.user.id, {
      query: "dosa",
      veg: true,
      limit: 1,
    });
    const dish = matches.restaurants[0]?.matching_dishes[0];
    expect(dish).toBeDefined();

    const turn = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "Something spicy under ₹300",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: dish!.id, qty: 4 },
        },
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: dish!.id, qty: 1 },
        },
        { type: "text", text: "Added your dosa." },
      ]),
    });
    const done = await drainTurn(turn);

    const cartAfter = await getCart(ctx.db, user.user.id);
    expect(cartAfter.items[0]?.qty).toBe(1);
    expect(done.result.toolCalls[1]?.output_summary).toContain(
      "already in your cart this turn",
    );
  });

  it("uses exact stated qty across turns ('add 3' -> 3, next turn 'add one more' -> 4)", async () => {
    const user = await signupUser(ctx.db, {
      email: "cross-turn-add-qty@example.com",
      password: "password-12345",
      name: "Cross Turn Add Qty",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const matches = await searchRestaurants(ctx.db, user.user.id, {
      query: "dosa",
      veg: true,
      limit: 1,
    });
    const dish = matches.restaurants[0]?.matching_dishes[0];
    expect(dish).toBeDefined();

    const t1 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      message: "add 3",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: dish!.id, qty: 1 },
        },
        { type: "text", text: "Added 3 dosas." },
      ]),
    });
    await drainTurn(t1);
    expect((await getCart(ctx.db, user.user.id)).items[0]?.qty).toBe(3);

    const t2 = await runGenieTurn({
      db: ctx.db,
      userId: user.user.id,
      conversationId: t1.conversationId,
      message: "add one more",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: dish!.id, qty: 1 },
        },
        { type: "text", text: "Added 1 more dosa." },
      ]),
    });
    await drainTurn(t2);
    expect((await getCart(ctx.db, user.user.id)).items[0]?.qty).toBe(4);
  });

  it("carries requested quantity across follow-up turns ('for two' + 'the first one' -> 2, 'something spicy' + 'yes' -> 1, 'add 3' + 'yes' -> 3)", async () => {
    const user1 = await signupUser(ctx.db, {
      email: "qty-carry-two@example.com",
      password: "password-12345",
      name: "Qty Carry Two",
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
    });
    const biryaniMatches = await searchRestaurants(ctx.db, user1.user.id, {
      query: "biryani",
      limit: 1,
    });
    const biryani = biryaniMatches.restaurants[0]?.matching_dishes[0];
    expect(biryani).toBeDefined();

    const t1 = await runGenieTurn({
      db: ctx.db,
      userId: user1.user.id,
      message: "chicken biryani for two",
      model: createScriptedModel([
        { type: "text", text: `Would you like ${biryani!.name}?` },
      ]),
    });
    await drainTurn(t1);
    const t2 = await runGenieTurn({
      db: ctx.db,
      userId: user1.user.id,
      conversationId: t1.conversationId,
      message: "the first one",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: biryani!.id, qty: 1 },
        },
        { type: "text", text: "Added 2 biryanis." },
      ]),
    });
    await drainTurn(t2);
    expect((await getCart(ctx.db, user1.user.id)).items[0]?.qty).toBe(2);

    const user2 = await signupUser(ctx.db, {
      email: "qty-carry-one@example.com",
      password: "password-12345",
      name: "Qty Carry One",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const dosaMatches = await searchRestaurants(ctx.db, user2.user.id, {
      query: "dosa",
      veg: true,
      limit: 1,
    });
    const dosa = dosaMatches.restaurants[0]?.matching_dishes[0];
    expect(dosa).toBeDefined();

    const s1 = await runGenieTurn({
      db: ctx.db,
      userId: user2.user.id,
      message: "something spicy",
      model: createScriptedModel([
        { type: "text", text: `How about ${dosa!.name}?` },
      ]),
    });
    await drainTurn(s1);
    const s2 = await runGenieTurn({
      db: ctx.db,
      userId: user2.user.id,
      conversationId: s1.conversationId,
      message: "yes",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: dosa!.id, qty: 4 },
        },
        { type: "text", text: "Added dosa." },
      ]),
    });
    await drainTurn(s2);
    expect((await getCart(ctx.db, user2.user.id)).items[0]?.qty).toBe(1);

    const user3 = await signupUser(ctx.db, {
      email: "qty-carry-three@example.com",
      password: "password-12345",
      name: "Qty Carry Three",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const p1 = await runGenieTurn({
      db: ctx.db,
      userId: user3.user.id,
      message: "add 3",
      model: createScriptedModel([
        { type: "text", text: `Add 3 of ${dosa!.name}?` },
      ]),
    });
    await drainTurn(p1);
    const p2 = await runGenieTurn({
      db: ctx.db,
      userId: user3.user.id,
      conversationId: p1.conversationId,
      message: "yes",
      model: createScriptedModel([
        {
          type: "tool",
          toolName: "add_to_cart",
          input: { dish_id: dosa!.id, qty: 1 },
        },
        { type: "text", text: "Added 3 dosas." },
      ]),
    });
    await drainTurn(p2);
    expect((await getCart(ctx.db, user3.user.id)).items[0]?.qty).toBe(3);
  });
});
