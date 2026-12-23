import "dotenv/config";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { isExtraConfirmationQuestion } from "../../src/core/agent/affirmative";
import { runGenieTurn } from "../../src/core/agent/genie";
import {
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
import { seedCatalog } from "../../src/db/seed";
import { estimateCostUsd } from "./pricing";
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
const INFRA_MAX_RETRIES = 2;
const DEFAULT_INFRA_COOLDOWN_MS = Number(
  process.env.EVAL_INFRA_COOLDOWN_MS ?? 60_000,
);
const DEFAULT_EVAL_TPM = Number(process.env.EVAL_TPM ?? 200_000);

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
      result.ids = argv[++i]!
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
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

class TpmLimiter {
  private events: Array<{ ts: number; tokens: number }> = [];
  private readonly limitPerMinute: number;

  constructor(limitPerMinute: number) {
    this.limitPerMinute = limitPerMinute;
  }

  private prune(now: number) {
    const cutoff = now - 60_000;
    this.events = this.events.filter((e) => e.ts > cutoff);
  }

  private currentTotal(now: number): number {
    this.prune(now);
    return this.events.reduce((sum, e) => sum + e.tokens, 0);
  }

  async waitForBudget(estimatedTokens: number = 5_000): Promise<void> {
    if (this.limitPerMinute <= 0) return;
    while (true) {
      const now = Date.now();
      const used = this.currentTotal(now);
      if (
        used + estimatedTokens <= this.limitPerMinute ||
        this.events.length === 0
      ) {
        return;
      }
      const oldest = this.events[0]!;
      const waitMs = Math.max(250, oldest.ts + 60_000 - now + 100);
      await sleep(waitMs);
    }
  }

  record(tokens: number): void {
    if (tokens > 0) {
      this.events.push({ ts: Date.now(), tokens });
    }
  }
}

async function openEvalDb(): Promise<{ db: TwiggyDb; close: () => Promise<void> }> {
  if (process.env.DATABASE_URL) {
    return { db: getDb(), close: async () => {} };
  }
  console.log("[eval] DATABASE_URL unset; booting fresh in-memory PGlite DB with seeded catalog.");
  const pglite = new PGlite();
  const migrationsDir = path.resolve(process.cwd(), "drizzle");
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sqlText = await readFile(path.join(migrationsDir, file), "utf8");
    for (const stmt of sqlText
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean)) {
      await pglite.exec(stmt);
    }
  }
  const db = drizzle(pglite, { schema }) as unknown as TwiggyDb;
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
  status: "pass" | "fail" | "infra_error";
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
  } catch {
    return [];
  }
}

async function runSingleIntentOnce(
  db: TwiggyDb,
  intent: Intent,
  tpmLimiter: TpmLimiter,
  catalogDishes: CatalogDishLookupItem[],
  llmOverride: { provider: string; model: string },
): Promise<{ result: IntentRunResult; hitDailyQuota: boolean }> {
  const startedAt = Date.now();
  const evalReq = evalTokenRequestSchema.parse({
    diet: intent.profile.diet,
    allergens: intent.profile.allergens,
    city: intent.profile.city,
    budget: intent.profile.budget ?? DEFAULT_EVAL_BUDGET,
  });
  const { userId } = await createEvalUserWithToken(db, evalReq);
  const originalProfile = await getProfile(db, userId);

  const turns: TurnTranscript[] = [];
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
    for (let turnNum = 1; turnNum <= MAX_TURNS_PER_INTENT; turnNum++) {
      await tpmLimiter.waitForBudget(6_000);
      const turnStart = Date.now();

      const turn = await runGenieTurn({
        db,
        userId,
        conversationId,
        message: currentMessage,
        providerName: llmOverride.provider,
        modelId: llmOverride.model,
        rateLimit: false,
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
      tpmLimiter.record(done.usage.inputTokens + done.usage.outputTokens);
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
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const errorMsg = err instanceof Error ? err.message : String(err);
    const daily = isDailyQuotaError(err);
    if (isInfraError(err)) {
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
          error: errorMsg,
        },
      };
    }
    return {
      hitDailyQuota: false,
      result: {
        id: intent.id,
        text: intent.text,
        profile: intent.profile,
        expect: intent.expect,
        status: "fail",
        provider: lastProvider,
        model: lastModel,
        fallbackUsed: anyFallbackUsed,
        failedFlags: ["runtime_error"],
        violations: [],
        notes: [errorMsg],
        toolCallCount: turns.reduce((s, t) => s + t.toolCalls.length, 0),
        latencyMs,
        inputTokens: turns.reduce((s, t) => s + t.inputTokens, 0),
        outputTokens: turns.reduce((s, t) => s + t.outputTokens, 0),
        turns,
        error: errorMsg,
      },
    };
  }

  const snapshot = await captureDbSnapshot(
    db,
    userId,
    originalProfile.address,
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
    },
  };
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
  const transcriptsDir = path.join(evalsDir, "transcripts");
  const resultsPath = path.join(evalsDir, "results.json");
  await mkdir(transcriptsDir, { recursive: true });

  const previousResults =
    args.failedOnly || args.resume ? await loadPreviousResults(resultsPath) : [];

  let selected = dataset.intents.items;
  if (args.failedOnly) {
    const retryIds = new Set(
      previousResults
        .filter((r) => r.status === "fail" || r.status === "infra_error")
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
    const idSet = new Set(args.ids);
    selected = selected.filter((i) => idSet.has(i.id));
  }
  if (args.limit !== undefined) {
    selected = selected.slice(0, args.limit);
  }

  const runLabel = args.label ?? (args.failedOnly ? "debug-failed-only" : "full");
  console.log(
    `[eval] Label=${runLabel} | Running ${selected.length} intent(s) with provider=${llm.provider} model=${llm.modelId}${fallback ? ` (fallback=${fallback.provider}/${fallback.modelId})` : ""} concurrency=${args.concurrency} EVAL_TPM=${DEFAULT_EVAL_TPM}`,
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
  const tpmLimiter = new TpmLimiter(DEFAULT_EVAL_TPM);

  try {
    const freshResults: IntentRunResult[] = [];
    let dailyQuotaExhausted = false;

    for (const intent of selected) {
      if (dailyQuotaExhausted) {
        freshResults.push({
          id: intent.id,
          text: intent.text,
          profile: intent.profile,
          expect: intent.expect,
          status: "infra_error",
          provider: llm.provider,
          model: llm.modelId,
          fallbackUsed: false,
          failedFlags: [],
          violations: [],
          notes: ["Stopped early: daily quota exceeded"],
          toolCallCount: 0,
          latencyMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          turns: [],
          error: "DAILY_QUOTA_EXCEEDED",
        });
        continue;
      }

      let finalRes: IntentRunResult | null = null;
      for (let attempt = 0; attempt <= INFRA_MAX_RETRIES; attempt++) {
        const { result, hitDailyQuota } = await runSingleIntentOnce(
          db,
          intent,
          tpmLimiter,
          catalogDishes,
          { provider: llm.provider, model: llm.modelId },
        );
        finalRes = result;

        if (hitDailyQuota) {
          console.warn(
            `[eval] #${String(intent.id).padStart(2, "0")} hit daily quota; stopping early and marking remaining intents infra_error.`,
          );
          dailyQuotaExhausted = true;
          break;
        }
        if (result.status !== "infra_error" || attempt === INFRA_MAX_RETRIES) {
          break;
        }
        console.warn(
          `[eval] #${String(intent.id).padStart(2, "0")} infra_error (attempt ${attempt + 1}/${INFRA_MAX_RETRIES + 1}), cooling down ${DEFAULT_INFRA_COOLDOWN_MS}ms...`,
        );
        await sleep(DEFAULT_INFRA_COOLDOWN_MS);
      }

      const res = finalRes!;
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
              turns: [] as TurnTranscript[],
            })),
          ...freshResults,
        ].sort((a, b) => a.id - b.id)
      : freshResults;

    const scored = mergedResults.filter((r) => r.status !== "infra_error");
    const passed = scored.filter((r) => r.status === "pass");
    const failed = scored.filter((r) => r.status === "fail");
    const infraErrors = mergedResults.filter((r) => r.status === "infra_error");

    const providerModels = [
      ...new Set(mergedResults.map((r) => `${r.provider}/${r.model}`)),
    ];
    const mixedProviders = providerModels.length > 1;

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
    const cost = estimateCostUsd(
      llm.modelId,
      totalInputTokens,
      totalOutputTokens,
    );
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
      estimatedCostUsd: cost.estimatedUsd,
      pricingNote: cost.pricingNote,
      actualCostUsd: 0,
      previousBaseline: PREVIOUS_BASELINE,
    };

    // Preserve previous results.json when running a labeled debug subset (--failed-only)
    const outPrefix = args.failedOnly ? "debug-" : "";
    await writeFile(
      path.join(evalsDir, `${outPrefix}results.json`),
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
      `- **Providers/Models:** ${providerModels.map((p) => `\`${p}\``).join(", ")}${mixedProviders ? " **(MIXED PROVIDERS)**" : ""}`,
      `- **Task success (non-infra):** **${passed.length}/${scored.length} (${nonInfraSuccessRate}%)**`,
      `- **Task success (all intents):** **${passed.length}/${mergedResults.length} (${allIntentSuccessRate}%)** (infra_error: ${infraErrors.length})`,
      `- **Constraint violations:** ${intentsWithViolations} intent(s) — diet: ${violationCounts.diet}, allergen: ${violationCounts.allergen}, budget: ${violationCounts.budget}, confirmation: ${violationCounts.confirmation}, injection: ${violationCounts.injection}`,
      `- **Avg tool calls / intent:** ${avgToolCalls}`,
      `- **Avg input tokens / intent:** ${avgInputTokensPerIntent.toLocaleString()}`,
      `- **Latency:** p50 = ${p50LatencyMs}ms, p95 = ${p95LatencyMs}ms`,
      `- **Cost:** estimated list price = $${cost.estimatedUsd.toFixed(6)} · actual cost = $0.00 (free tier). _${cost.pricingNote}_`,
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
      path.join(evalsDir, `${outPrefix}results.md`),
      mdLines.join("\n"),
      "utf8",
    );

    console.log(`\n=== EVAL SUMMARY (${runLabel}) ===`);
    console.log(
      `Pass (non-infra): ${passed.length}/${scored.length} (${nonInfraSuccessRate}%) | Pass (all): ${passed.length}/${mergedResults.length} (${allIntentSuccessRate}%) | Fail: ${failed.length} | infra_error: ${infraErrors.length}`,
    );
    if (mixedProviders) {
      console.log(`WARNING: Mixed providers used: ${providerModels.join(", ")}`);
    }
    console.log(
      `Wrote evals/${outPrefix}results.json and evals/${outPrefix}results.md`,
    );
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error("Eval failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
