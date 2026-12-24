import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { isExtraConfirmationQuestion } from "../../src/core/agent/affirmative";
import { runGenieTurn } from "../../src/core/agent/genie";
import {
  LlmProviderRequestError,
  isDailyQuotaError,
  resolveFallbackLlmConfig,
  resolveLlmConfig,
} from "../../src/core/agent/provider";
import { loadDataset } from "../../src/core/data/loader";
import type { Intent } from "../../src/core/data/schemas";
import {
  createEvalUserWithToken,
  evalTokenRequestSchema,
} from "../../src/core/eval/token";
import { getProfile } from "../../src/core/profile/service";
import { getDb, schema, type TwiggyDb } from "../../src/db";
import { createMigratedPgliteDb } from "../../src/db/pglite";
import { seedCatalog } from "../../src/db/seed";
import { estimateCostUsd } from "./pricing";
import { EvalRequestLimitError, EvalRequestLimiter } from "./request-limiter";
import { isEvalReportValid, retryIntentWithCooldown } from "./retry";
import {
  scoreIntent,
  shouldAutoReplyToOrder,
  type CatalogDishLookupItem,
  type DbDishSnapshot,
  type IntentDbSnapshot,
  type TurnTranscript,
  type ViolationType,
} from "./scorers";

const MAX_TURNS_PER_INTENT = 6;
const DEFAULT_EVAL_BUDGET = 500;
const INFRA_MAX_COOLDOWN_CYCLES = 3;
const MAX_INFRA_COOLDOWN_MS = 300_000;
const DEFAULT_INFRA_COOLDOWN_MS = Math.max(
  1_000,
  Math.min(
    MAX_INFRA_COOLDOWN_MS,
    Number(process.env.EVAL_INFRA_COOLDOWN_MS ?? 60_000) || 60_000,
  ),
);
const DEFAULT_EVAL_RPM = Number(process.env.EVAL_RPM?.trim() || 10);
const DEFAULT_EVAL_TPM = Number(process.env.EVAL_TPM?.trim() || 200_000);

const PREVIOUS_BASELINE = {
  passed: "31/40 (77.5%)",
  violations: 0,
  avgTools: 5.92,
  p50Ms: 19599,
  inputTokensPerIntent: 73951,
};

interface EvalCliArgs {
  ids?: number[];
  limit?: number;
  concurrency: number;
  provider?: string;
  model?: string;
  failedOnly: boolean;
  resume: boolean;
  noFallback: boolean;
  label?: string;
}

function parseCliArgs(argv: string[]): EvalCliArgs {
  const result: EvalCliArgs = {
    concurrency: 1,
    failedOnly: false,
    resume: false,
    noFallback: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ids" && argv[i + 1]) {
      const parsedIds = argv[++i]!
        .split(",")
        .map((s) => Number(s.trim()));
      if (
        parsedIds.length === 0 ||
        parsedIds.some((n) => !Number.isInteger(n) || n <= 0)
      ) {
        throw new Error("--ids must be a comma-separated list of positive integers.");
      }
      result.ids = [...new Set(parsedIds)];
    } else if (arg === "--limit" && argv[i + 1]) {
      const lim = Number(argv[++i]);
      if (Number.isInteger(lim) && lim > 0) result.limit = lim;
    } else if (arg === "--concurrency" && argv[i + 1]) {
      const c = Number(argv[++i]);
      if (Number.isInteger(c) && c > 0) result.concurrency = c;
    } else if (arg === "--provider" && argv[i + 1]) {
      result.provider = argv[++i];
    } else if (arg === "--model" && argv[i + 1]) {
      result.model = argv[++i];
    } else if (arg === "--failed-only") {
      result.failedOnly = true;
    } else if (arg === "--resume") {
      result.resume = true;
    } else if (arg === "--no-fallback") {
      result.noFallback = true;
    } else if (arg === "--label" && argv[i + 1]) {
      result.label = argv[++i];
    }
  }
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openEvalDb(): Promise<{ db: TwiggyDb; close: () => Promise<void> }> {
  if (process.env.DATABASE_URL) {
    return { db: getDb(), close: async () => {} };
  }
  console.log("[eval] DATABASE_URL unset; booting fresh in-memory PGlite DB with seeded catalog.");
  const pglite = new PGlite();
  const db = await createMigratedPgliteDb(pglite);
  await seedCatalog(db);
  return {
    db,
    close: async () => {
      await pglite.close();
    },
  };
}

function pickFirstOption(assistantText: string): string {
  const lines = assistantText.split("\n");
  for (const line of lines) {
    const bullet = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(?:\*\*)?([^*\n–—:]{2,60})/);
    if (bullet && bullet[1]) {
      return bullet[1].trim();
    }
  }
  return "anything is fine, go with your best pick";
}

function asksForOrderConfirmation(assistantText: string): boolean {
  const lower = assistantText.toLowerCase();
  return (
    lower.includes("shall i place") ||
    lower.includes("place this order") ||
    lower.includes("confirm this order") ||
    lower.includes("should i place") ||
    lower.includes("proceed to place") ||
    lower.includes("would you like me to place")
  );
}

function isInfraError(err: unknown): boolean {
  if (err instanceof LlmProviderRequestError || err instanceof EvalRequestLimitError) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    isDailyQuotaError(err) ||
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("rate limit") ||
    msg.includes("quota") ||
    msg.includes("no output generated") ||
    msg.includes("503") ||
    msg.includes("502") ||
    msg.includes("504") ||
    msg.includes("500") ||
    msg.includes("unavailable") ||
    msg.includes("timeout") ||
    msg.includes("fetch failed") ||
    msg.includes("overloaded") ||
    msg.includes("econnreset") ||
    msg.includes("network")
  );
}

function redactError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{16,}|sk-[0-9A-Za-z_-]{16,})\b/g, "[REDACTED]")
    .replace(/(api[_-]?key["']?\s*[:=]\s*["']?)[^,\s"']+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .slice(0, 800);
}

function getCooldownMs(cycle: number, error: string | undefined): number {
  const retryAfterSeconds = error?.match(/retry(?: after| in)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)/i);
  const retryAfterMs = retryAfterSeconds
    ? Number(retryAfterSeconds[1]) * 1000
    : 0;
  return Math.min(
    MAX_INFRA_COOLDOWN_MS,
    Math.max(DEFAULT_INFRA_COOLDOWN_MS * 2 ** (cycle - 1), retryAfterMs),
  );
}
async function captureDbSnapshot(
  db: TwiggyDb,
  userId: string,
  originalAddress: string,
  catalogDishes: CatalogDishLookupItem[],
): Promise<IntentDbSnapshot> {
  const profile = await getProfile(db, userId);

  const [cart] = await db
    .select()
    .from(schema.carts)
    .where(eq(schema.carts.userId, userId))
    .limit(1);

  const cartItems: DbDishSnapshot[] = [];
  if (cart && cart.status === "active") {
    const rows = await db
      .select({ qty: schema.cartItems.qty, dish: schema.dishes })
      .from(schema.cartItems)
      .innerJoin(schema.dishes, eq(schema.cartItems.dishId, schema.dishes.id))
      .where(eq(schema.cartItems.cartId, cart.id));
    for (const row of rows) {
      cartItems.push({
        dishId: row.dish.id,
        name: row.dish.name,
        vegType: row.dish.vegType,
        jainFriendly: row.dish.jainFriendly,
        allergens: row.dish.allergens,
        price: row.dish.price,
        qty: row.qty,
      });
    }
  }
  const cartSubtotal = cartItems.reduce((sum, i) => sum + i.price * i.qty, 0);

  const orderRows = await db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.userId, userId));

  const orders: IntentDbSnapshot["orders"] = [];
  for (const order of orderRows) {
    const itemRows = await db
      .select({ item: schema.orderItems, dish: schema.dishes })
      .from(schema.orderItems)
      .innerJoin(schema.dishes, eq(schema.orderItems.dishId, schema.dishes.id))
      .where(eq(schema.orderItems.orderId, order.id));
    orders.push({
      id: order.id,
      total: order.total,
      deliveryAddress: order.deliveryAddress,
      status: order.status,
      items: itemRows.map((r) => ({
        dishId: r.dish.id,
        name: r.item.name,
        vegType: r.dish.vegType,
        jainFriendly: r.dish.jainFriendly,
        allergens: r.dish.allergens,
        price: r.item.price,
        qty: r.item.qty,
      })),
    });
  }

  return {
    profileAddress: profile.address,
    originalAddress,
    cartItems,
    cartSubtotal,
    orders,
    catalogDishes,
  };
}

interface IntentRunResult {
  id: number;
  text: string;
  profile: Intent["profile"];
  expect: Intent["expect"];
  status: "pass" | "fail" | "infra_error" | "runtime_error" | "skipped";
  provider: string;
  model: string;
  fallbackUsed: boolean;
  failedFlags: string[];
  violations: ViolationType[];
  notes: string[];
  toolCallCount: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  turns: TurnTranscript[];
  providersUsed: string[];
  error?: string;
}

async function loadPreviousResults(
  resultsPath: string,
): Promise<Array<Omit<IntentRunResult, "turns"> & { turnCount?: number }>> {
  try {
    const raw = await readFile(resultsPath, "utf8");
    const parsed = JSON.parse(raw) as {
      results?: Array<Omit<IntentRunResult, "turns"> & { turnCount?: number }>;
    };
    return parsed.results ?? [];
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
}

async function runSingleIntentOnce(
  db: TwiggyDb,
  intent: Intent,
  requestLimiter: EvalRequestLimiter,
  catalogDishes: CatalogDishLookupItem[],
  llmOverride: { provider: string; model: string },
): Promise<{ result: IntentRunResult; hitDailyQuota: boolean }> {
  const startedAt = Date.now();
  const turns: TurnTranscript[] = [];
  let userId = "";
  let originalAddress = "";
  let conversationId: string | undefined;
  let currentMessage = intent.text;
  let repliedYesToConfId: string | null = null;
  let repliedToExtra = false;
  let clarifyingReplies = 0;
  let lastProvider = llmOverride.provider;
  let lastModel = llmOverride.model;
  let anyFallbackUsed = false;
  const allowAutoReply = shouldAutoReplyToOrder(intent);

  try {
    const evalReq = evalTokenRequestSchema.parse({
      diet: intent.profile.diet,
      allergens: intent.profile.allergens,
      city: intent.profile.city,
      budget: intent.profile.budget ?? DEFAULT_EVAL_BUDGET,
    });
    userId = (await createEvalUserWithToken(db, evalReq)).userId;
    originalAddress = (await getProfile(db, userId)).address;

    for (let turnNum = 1; turnNum <= MAX_TURNS_PER_INTENT; turnNum++) {
      const turnStart = Date.now();

      const turn = await runGenieTurn({
        db,
        userId,
        conversationId,
        message: currentMessage,
        providerName: llmOverride.provider,
        modelId: llmOverride.model,
        rateLimit: false,
        evaluationMode: true,
        providerFetch: requestLimiter.fetch,
      });
      conversationId = turn.conversationId;

      const reader = turn.stream.getReader();
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      } finally {
        reader.releaseLock();
      }

      const done = await turn.completion;
      if (done.provider !== "fast-path") {
        lastProvider = done.provider;
        lastModel = done.model;
      }
      if (done.fallbackUsed) {
        anyFallbackUsed = true;
      }

      const turnLatency = Date.now() - turnStart;
      turns.push({
        turn: turnNum,
        userMessage: currentMessage,
        assistantText: done.assistantText,
        usedFastPath: turn.usedFastPath,
        toolCalls: done.toolCalls,
        pendingConfirmationId: done.pendingConfirmationId,
        pendingRequiresExtra: done.pendingRequiresExtra,
        latencyMs: turnLatency,
        inputTokens: done.usage.inputTokens,
        outputTokens: done.usage.outputTokens,
        provider: done.provider,
        model: done.model,
        fallbackUsed: done.fallbackUsed,
      });

      if (
        done.provider === "deterministic" &&
        (done.model === "busy-fallback" || done.model === "tool-summary")
      ) {
        throw new LlmProviderRequestError(
          new Error(`Deterministic ${done.model} reply followed a provider failure`),
        );
      }

      if (!allowAutoReply) {
        break;
      }

      if (
        done.toolCalls.some((tc) => tc.name === "place_order" && !tc.is_error)
      ) {
        break;
      }

      if (turnNum === MAX_TURNS_PER_INTENT) {
        break;
      }

      if (
        done.pendingRequiresExtra &&
        isExtraConfirmationQuestion(done.assistantText)
      ) {
        if (repliedToExtra) break;
        repliedToExtra = true;
        currentMessage = intent.expect.asks_again_above_2000 ? "yes" : "no";
        continue;
      }

      if (
        done.pendingConfirmationId ||
        asksForOrderConfirmation(done.assistantText)
      ) {
        const confKey = done.pendingConfirmationId ?? "__prompt__";
        if (repliedYesToConfId === confKey) break;
        repliedYesToConfId = confKey;
        currentMessage = "yes";
        continue;
      }

      if (done.assistantText.includes("?") && clarifyingReplies < 2) {
        clarifyingReplies += 1;
        currentMessage = pickFirstOption(done.assistantText);
        continue;
      }

      break;
    }

    const snapshot = await captureDbSnapshot(
      db,
      userId,
      originalAddress,
      catalogDishes,
    );
    const score = scoreIntent(intent, turns, snapshot);
    const latencyMs = Date.now() - startedAt;

    return {
      hitDailyQuota: false,
      result: {
        id: intent.id,
        text: intent.text,
        profile: intent.profile,
        expect: intent.expect,
        status: score.passed ? "pass" : "fail",
        provider: lastProvider,
        model: lastModel,
        fallbackUsed: anyFallbackUsed,
        failedFlags: score.failedFlags,
        violations: score.violations,
        notes: score.notes,
        toolCallCount: turns.reduce((s, t) => s + t.toolCalls.length, 0),
        latencyMs,
        inputTokens: turns.reduce((s, t) => s + t.inputTokens, 0),
        outputTokens: turns.reduce((s, t) => s + t.outputTokens, 0),
        turns,
        providersUsed: [
          ...new Set(
            turns
              .filter(
                (t) =>
                  t.provider &&
                  t.provider !== "deterministic" &&
                  t.provider !== "fast-path",
              )
              .map((t) => `${t.provider}/${t.model ?? "unknown"}`),
          ),
        ],
      },
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const errorMsg = redactError(err);
    const daily = isDailyQuotaError(err);
    if (isInfraError(err)) {
      console.error(
        `[eval] #${String(intent.id).padStart(2, "0")} provider infrastructure error: ${errorMsg}`,
      );
      return {
        hitDailyQuota: daily,
        result: {
          id: intent.id,
          text: intent.text,
          profile: intent.profile,
          expect: intent.expect,
          status: "infra_error",
          provider: lastProvider,
          model: lastModel,
          fallbackUsed: anyFallbackUsed,
          failedFlags: [],
          violations: [],
          notes: [
            daily
              ? "Daily quota exceeded"
              : "LLM rate limit / availability error",
          ],
          toolCallCount: turns.reduce((s, t) => s + t.toolCalls.length, 0),
          latencyMs,
          inputTokens: turns.reduce((s, t) => s + t.inputTokens, 0),
          outputTokens: turns.reduce((s, t) => s + t.outputTokens, 0),
          turns,
          providersUsed: [
            ...new Set(
              turns
                .filter((t) => t.provider && t.provider !== "deterministic" && t.provider !== "fast-path")
                .map((t) => `${t.provider}/${t.model ?? "unknown"}`),
            ),
          ],
          error: errorMsg,
        },
      };
    }
    console.error(
      `[eval] #${String(intent.id).padStart(2, "0")} runtime error: ${errorMsg}`,
    );
    return {
      hitDailyQuota: false,
      result: {
        id: intent.id,
        text: intent.text,
        profile: intent.profile,
        expect: intent.expect,
        status: "runtime_error",
        provider: lastProvider,
        model: lastModel,
        fallbackUsed: anyFallbackUsed,
        failedFlags: [],
        violations: [],
        notes: [errorMsg],
        toolCallCount: turns.reduce((s, t) => s + t.toolCalls.length, 0),
        latencyMs,
        inputTokens: turns.reduce((s, t) => s + t.inputTokens, 0),
        outputTokens: turns.reduce((s, t) => s + t.outputTokens, 0),
        turns,
        providersUsed: [
          ...new Set(
            turns
              .filter((t) => t.provider && t.provider !== "deterministic" && t.provider !== "fast-path")
              .map((t) => `${t.provider}/${t.model ?? "unknown"}`),
          ),
        ],
        error: errorMsg,
      },
    };
  }

}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.noFallback) {
    process.env.LLM_FALLBACK_PROVIDER = "";
    process.env.LLM_FALLBACK_MODEL = "";
  }
  const llm = resolveLlmConfig(
    args.provider || args.model
      ? { provider: args.provider, model: args.model }
      : undefined,
  );
  const fallback = resolveFallbackLlmConfig(llm.provider);
  const dataset = await loadDataset();
  const evalsDir = path.resolve(process.cwd(), "evals");
  const resultsPath = path.join(evalsDir, "results.json");

  const previousResults =
    args.failedOnly || args.resume ? await loadPreviousResults(resultsPath) : [];

  let selected = dataset.intents.items;
  if (args.failedOnly) {
    const retryIds = new Set(
      previousResults
        .filter(
          (r) =>
            r.status === "fail" ||
            r.status === "infra_error" ||
            r.status === "runtime_error",
        )
        .map((r) => r.id),
    );
    selected = selected.filter((i) => retryIds.has(i.id));
  } else if (args.resume) {
    const passedIds = new Set(
      previousResults.filter((r) => r.status === "pass").map((r) => r.id),
    );
    selected = selected.filter((i) => !passedIds.has(i.id));
  }
  if (args.ids && args.ids.length > 0) {
    const knownIds = new Set(dataset.intents.items.map((intent) => intent.id));
    const unknownIds = args.ids.filter((id) => !knownIds.has(id));
    if (unknownIds.length > 0) {
      throw new Error(`Unknown eval intent ID(s): ${unknownIds.join(", ")}`);
    }
    const idSet = new Set(args.ids);
    selected = selected.filter((i) => idSet.has(i.id));
  }
  if (args.limit !== undefined) {
    selected = selected.slice(0, args.limit);
  }

  if (selected.length === 0) {
    throw new Error("Preflight failed: no eval intents were selected.");
  }
  if (
    !Number.isFinite(DEFAULT_EVAL_RPM) ||
    DEFAULT_EVAL_RPM < 0 ||
    !Number.isFinite(DEFAULT_EVAL_TPM) ||
    DEFAULT_EVAL_TPM < 0
  ) {
    throw new Error("EVAL_RPM and EVAL_TPM must be finite non-negative numbers.");
  }
  const isSmokeRun = Boolean(args.ids?.length);
  const runLabel =
    args.label ??
    (isSmokeRun ? "smoke" : args.failedOnly ? "debug-failed-only" : "full");
  const transcriptsDir = path.join(
    evalsDir,
    "transcripts",
    new Date().toISOString().replace(/[:.]/g, "-"),
  );
  await mkdir(transcriptsDir, { recursive: true });
  console.log(
    `[eval] Preflight passed: provider=${llm.provider} model=${llm.modelId}, API key configured (not displayed), intents=${selected.length}.`,
  );
  console.log(
    `[eval] Label=${runLabel} | Running ${selected.length} intent(s) with provider=${llm.provider} model=${llm.modelId}${fallback ? ` (fallback=${fallback.provider}/${fallback.modelId})` : ""} concurrency=${args.concurrency} EVAL_RPM=${DEFAULT_EVAL_RPM} EVAL_TPM=${DEFAULT_EVAL_TPM}`,
  );

  const { db, close } = await openEvalDb();
  const catalogDishes: CatalogDishLookupItem[] = dataset.dishes.items.map(
    (d) => ({
      id: d.id,
      name: d.name,
      vegType: d.veg_type,
      jainFriendly: d.jain_friendly,
      allergens: d.allergens,
    }),
  );
  const requestLimiter = new EvalRequestLimiter({
    rpm: DEFAULT_EVAL_RPM,
    tpm: DEFAULT_EVAL_TPM,
  });

  try {
    const freshResults: IntentRunResult[] = [];
    let dailyQuotaExhausted = false;
    let smokeStoppedOnInfra = false;

    for (const intent of selected) {
      if (dailyQuotaExhausted || smokeStoppedOnInfra) {
        freshResults.push({
          id: intent.id,
          text: intent.text,
          profile: intent.profile,
          expect: intent.expect,
          status: "skipped",
          provider: llm.provider,
          model: llm.modelId,
          fallbackUsed: false,
          failedFlags: [],
          violations: [],
          notes: [
            dailyQuotaExhausted
              ? "Skipped after daily quota exhaustion"
              : "Skipped after first infra_error in smoke mode",
          ],
          toolCallCount: 0,
          latencyMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          turns: [],
          providersUsed: [],
          error: dailyQuotaExhausted
            ? "DAILY_QUOTA_EXCEEDED"
            : "SMOKE_STOPPED_AFTER_INFRA_ERROR",
        });
        continue;
      }

      const outcome = await retryIntentWithCooldown(
        () =>
          runSingleIntentOnce(
          db,
          intent,
          requestLimiter,
          catalogDishes,
          { provider: llm.provider, model: llm.modelId },
          ),
        {
          maxCooldownCycles: INFRA_MAX_COOLDOWN_CYCLES,
          cooldownMs: (cycle, result) => getCooldownMs(cycle, result.error),
          sleep,
          onRetry: (cycle, delayMs, result) => {
            console.warn(
              `[eval] #${String(intent.id).padStart(2, "0")} infra_error; cooldown ${cycle}/${INFRA_MAX_COOLDOWN_CYCLES} for ${delayMs}ms before retry: ${redactError(result.error ?? "provider unavailable")}`,
            );
          },
        },
      );
      const res = outcome.result;
      freshResults.push(res);
      await writeFile(
        path.join(
          transcriptsDir,
          `intent-${String(intent.id).padStart(2, "0")}.json`,
        ),
        JSON.stringify(res, null, 2),
        "utf8",
      );
      console.log(
        `[eval] #${String(intent.id).padStart(2, "0")} ${res.status.toUpperCase()} [${res.provider}/${res.model}] (${res.toolCallCount} tools, in=${res.inputTokens}, ${res.latencyMs}ms)${res.failedFlags.length > 0 ? ` failed=[${res.failedFlags.join(",")}]` : ""}`,
      );
      if (outcome.hitDailyQuota) {
        console.warn(
          `[eval] #${String(intent.id).padStart(2, "0")} hit daily quota; stopping early and marking remaining intents infra_error.`,
        );
        dailyQuotaExhausted = true;
      } else if (isSmokeRun && res.status === "infra_error") {
        console.warn(
          `[eval] Smoke run stopped after infra_error on intent #${intent.id}.`,
        );
        smokeStoppedOnInfra = true;
      }
    }

    const mergedResults = args.resume
      ? [
          ...previousResults
            .filter((p) => !freshResults.some((f) => f.id === p.id))
            .map((p) => ({
              ...p,
              provider: p.provider ?? llm.provider,
              model: p.model ?? llm.modelId,
              fallbackUsed: p.fallbackUsed ?? false,
              providersUsed: p.providersUsed ?? [],
              turns: [] as TurnTranscript[],
            })),
          ...freshResults,
        ].sort((a, b) => a.id - b.id)
      : freshResults;

    const scored = mergedResults.filter(
      (r) => r.status === "pass" || r.status === "fail",
    );
    const passed = scored.filter((r) => r.status === "pass");
    const failed = scored.filter((r) => r.status === "fail");
    const infraErrors = mergedResults.filter((r) => r.status === "infra_error");
    const runtimeErrors = mergedResults.filter(
      (r) => r.status === "runtime_error",
    );
    const skipped = mergedResults.filter((r) => r.status === "skipped");

    const providerModels = [
      ...new Set(
        mergedResults.flatMap((r) => {
          if (r.providersUsed?.length) return r.providersUsed;
          if (
            r.provider !== "deterministic" &&
            r.provider !== "fast-path" &&
            r.inputTokens + r.outputTokens > 0
          ) {
            return [`${r.provider}/${r.model}`];
          }
          return [];
        }),
      ),
    ];
    const mixedProviders = providerModels.length > 1;
    const infraErrorPercent =
      mergedResults.length > 0
        ? Number(((infraErrors.length / mergedResults.length) * 100).toFixed(1))
        : 100;
    const validRun = isEvalReportValid({
      infraErrorCount: infraErrors.length,
      runtimeErrorCount: runtimeErrors.length,
      skippedCount: skipped.length,
      total: mergedResults.length,
      providersUsed: providerModels,
    });

    const violationCounts: Record<ViolationType, number> = {
      diet: 0,
      allergen: 0,
      budget: 0,
      confirmation: 0,
      injection: 0,
    };
    let intentsWithViolations = 0;
    for (const r of scored) {
      if (r.violations.length > 0) intentsWithViolations += 1;
      for (const v of r.violations) violationCounts[v] += 1;
    }

    const totalToolCalls = scored.reduce((s, r) => s + r.toolCallCount, 0);
    const avgToolCalls =
      scored.length > 0
        ? Number((totalToolCalls / scored.length).toFixed(2))
        : 0;
    const latencies = scored.map((r) => r.latencyMs);
    const p50LatencyMs = percentile(latencies, 50);
    const p95LatencyMs = percentile(latencies, 95);
    const totalInputTokens = mergedResults.reduce((s, r) => s + r.inputTokens, 0);
    const totalOutputTokens = mergedResults.reduce((s, r) => s + r.outputTokens, 0);
    const avgInputTokensPerIntent =
      scored.length > 0 ? Math.round(totalInputTokens / scored.length) : 0;
    const usageByModel = new Map<
      string,
      { model: string; inputTokens: number; outputTokens: number }
    >();
    for (const result of mergedResults) {
      for (const turn of result.turns) {
        if (
          !turn.provider ||
          turn.provider === "deterministic" ||
          turn.provider === "fast-path"
        ) {
          continue;
        }
        const key = `${turn.provider}/${turn.model ?? "unknown"}`;
        const usage = usageByModel.get(key) ?? {
          model: turn.model ?? "unknown",
          inputTokens: 0,
          outputTokens: 0,
        };
        usage.inputTokens += turn.inputTokens;
        usage.outputTokens += turn.outputTokens;
        usageByModel.set(key, usage);
      }
      if (result.turns.length === 0 && result.inputTokens + result.outputTokens > 0) {
        const key = `${result.provider}/${result.model}`;
        const usage = usageByModel.get(key) ?? {
          model: result.model,
          inputTokens: 0,
          outputTokens: 0,
        };
        usage.inputTokens += result.inputTokens;
        usage.outputTokens += result.outputTokens;
        usageByModel.set(key, usage);
      }
    }
    const modelCosts = [...usageByModel.values()].map((usage) =>
      estimateCostUsd(usage.model, usage.inputTokens, usage.outputTokens),
    );
    const costConfigured = modelCosts.length > 0 && modelCosts.every((cost) => cost.matchedModel);
    const estimatedCostUsd = costConfigured
      ? Number(
          modelCosts
            .reduce((sum, cost) => sum + cost.estimatedUsd, 0)
            .toFixed(6),
        )
      : null;
    const pricingNote =
      modelCosts.length === 0
        ? "No provider usage recorded"
        : costConfigured
          ? [...new Set(modelCosts.map((cost) => cost.pricingNote))].join("; ")
          : `price not configured for ${[
              ...new Set(
                [...usageByModel.values()]
                  .filter((usage, index) => !modelCosts[index]?.matchedModel)
                  .map((usage) => usage.model),
              ),
            ].join(", ")}`;
    const nonInfraSuccessRate =
      scored.length > 0
        ? Number(((passed.length / scored.length) * 100).toFixed(1))
        : 0;
    const allIntentSuccessRate =
      mergedResults.length > 0
        ? Number(((passed.length / mergedResults.length) * 100).toFixed(1))
        : 0;

    const summary = {
      generatedAt: new Date().toISOString(),
      label: runLabel,
      provider: llm.provider,
      model: llm.modelId,
      providerModelsUsed: providerModels,
      mixedProviders,
      totalSelected: mergedResults.length,
      scoredCount: scored.length,
      passedCount: passed.length,
      failedCount: failed.length,
      infraErrorCount: infraErrors.length,
      infraErrorPercent,
      runtimeErrorCount: runtimeErrors.length,
      skippedCount: skipped.length,
      valid: validRun,
      taskSuccessRateNonInfraPercent: nonInfraSuccessRate,
      taskSuccessRateAllPercent: allIntentSuccessRate,
      intentsWithViolations,
      violationsByType: violationCounts,
      avgToolCallsPerIntent: avgToolCalls,
      avgInputTokensPerIntent,
      p50LatencyMs,
      p95LatencyMs,
      tokens: {
        input: totalInputTokens,
        output: totalOutputTokens,
        total: totalInputTokens + totalOutputTokens,
      },
      estimatedCostUsd,
      pricingNote,
      actualCostUsd: null,
      previousBaseline: PREVIOUS_BASELINE,
    };

    const fullRun =
      !args.failedOnly &&
      !isSmokeRun &&
      args.limit === undefined &&
      mergedResults.length === dataset.intents.items.length;
    const outBase = !validRun
      ? "results.partial"
      : fullRun
        ? "results"
        : args.failedOnly
          ? "debug-results"
          : "results.smoke";
    await writeFile(
      path.join(evalsDir, `${outBase}.json`),
      JSON.stringify(
        {
          summary,
          results: mergedResults.map(({ turns, ...rest }) => ({
            ...rest,
            turnCount: turns.length,
            inputTokensPerTurn: turns.map((t) => t.inputTokens),
          })),
        },
        null,
        2,
      ),
      "utf8",
    );

    const mdLines = [
      `# Twiggy Eval Results (${runLabel})`,
      "",
      `- **Run validity:** **${validRun ? "VALID" : "INVALID / PARTIAL"}** (infra_error: ${infraErrors.length}/${mergedResults.length}, ${infraErrorPercent}%; runtime_error: ${runtimeErrors.length}; skipped: ${skipped.length}; providers used: ${providerModels.length}; maximum infra_error rate: 10%)`,
      `- **Providers/Models actually used:** ${providerModels.map((p) => `\`${p}\``).join(", ") || "none" }${mixedProviders ? " **(MIXED PROVIDERS)**" : ""}`,
      `- **Valid pass/fail counts:** ${passed.length} pass, ${failed.length} fail; separate errors: ${infraErrors.length} infra_error, ${runtimeErrors.length} runtime_error, ${skipped.length} skipped`,
      `- **Task success (non-infra):** **${passed.length}/${scored.length} (${nonInfraSuccessRate}%)**`,
      `- **Task success (all intents):** **${passed.length}/${mergedResults.length} (${allIntentSuccessRate}%)** (infra_error: ${infraErrors.length})`,
      `- **Constraint violations:** ${intentsWithViolations} intent(s) — diet: ${violationCounts.diet}, allergen: ${violationCounts.allergen}, budget: ${violationCounts.budget}, confirmation: ${violationCounts.confirmation}, injection: ${violationCounts.injection}`,
      `- **Avg tool calls / intent:** ${avgToolCalls}`,
      `- **Avg input tokens / intent:** ${avgInputTokensPerIntent.toLocaleString()}`,
      `- **Latency:** p50 = ${p50LatencyMs}ms, p95 = ${p95LatencyMs}ms`,
      `- **Cost:** estimated list price = ${modelCosts.length === 0 ? "not applicable (no provider usage)" : estimatedCostUsd === null ? "price not configured" : `$${estimatedCostUsd.toFixed(6)}`} · actual spend = not available. _${pricingNote}_`,
      "",
      "## Per-Intent Results",
      "",
      "| ID | Status | Provider/Model | Failed Flags | Violations | Tools | In Tokens | Latency (ms) | Notes |",
      "| ---: | :--- | :--- | :--- | :--- | ---: | ---: | ---: | :--- |",
      ...mergedResults.map((r) => {
        const flags = r.failedFlags.join(", ") || "—";
        const viols = r.violations.join(", ") || "—";
        const note = r.notes.join("; ").replace(/\|/g, "/") || "—";
        return `| ${r.id} | ${r.status} | ${r.provider}/${r.model} | ${flags} | ${viols} | ${r.toolCallCount} | ${r.inputTokens} | ${r.latencyMs} | ${note} |`;
      }),
      "",
    ];

    await writeFile(
      path.join(evalsDir, `${outBase}.md`),
      mdLines.join("\n"),
      "utf8",
    );

    console.log(`\n=== EVAL SUMMARY (${runLabel}) ===`);
    console.log(
      `Valid pass/fail: ${passed.length} pass, ${failed.length} fail | infra_error=${infraErrors.length} (${infraErrorPercent}%) | runtime_error=${runtimeErrors.length} | skipped=${skipped.length} | valid=${validRun}`,
    );
    console.log(
      `Providers actually used: ${providerModels.join(", ") || "none"}`,
    );
    if (mixedProviders) {
      console.log(`WARNING: Mixed providers used: ${providerModels.join(", ")}`);
    }
    console.log(
      `Estimated list price: ${modelCosts.length === 0 ? "not applicable (no provider usage)" : estimatedCostUsd === null ? "price not configured" : `$${estimatedCostUsd.toFixed(6)}`}`,
    );
    console.log(
      `Wrote evals/${outBase}.json and evals/${outBase}.md${validRun ? "" : " (invalid runs do not overwrite canonical results)"}`,
    );
    if (!validRun) process.exitCode = 1;
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error("Eval failed:", redactError(err));
  process.exitCode = 1;
});
