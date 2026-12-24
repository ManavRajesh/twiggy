import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import type { LanguageModel } from "ai";
import { AppError } from "../domain/errors";

export type LlmProviderName = "google" | "groq";

export interface ResolvedLlmConfig {
  provider: LlmProviderName;
  modelId: string;
  apiKey: string;
}

export class LlmProviderRequestError extends Error {
  readonly cause: unknown;

  constructor(cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`LLM provider request failed: ${message}`);
    this.name = "LlmProviderRequestError";
    this.cause = cause;
  }
}

const DEFAULT_MODELS: Record<LlmProviderName, string> = {
  google: "gemini-3.8-flash",
  groq: "openai/gpt-oss-120b",
};

const RETRY_STATUS_CODES = new Set([500, 502, 503, 504]);
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 400;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isDailyQuotaError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    msg.includes("per day") ||
    msg.includes("generaterequestsperday") ||
    msg.includes("daily quota") ||
    msg.includes("daily limit") ||
    /retry in \d+h/i.test(msg)
  );
}

export function isRateLimitError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    msg.includes("rate_limit")
  );
}

export function isQuotaOrServerError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  const modelNotFound =
    msg.includes("model_not_found") ||
    (msg.includes("model") &&
      (msg.includes("not found") || msg.includes("does not exist")));
  return (
    modelNotFound ||
    isDailyQuotaError(error) ||
    isRateLimitError(error) ||
    msg.includes("no output generated") ||
    msg.includes("500") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504") ||
    msg.includes("unavailable") ||
    msg.includes("overloaded")
  );
}

export function createRetryingFetch(
  baseFetch: typeof fetch = fetch,
  maxRetries: number = MAX_RETRIES,
  baseDelayMs: number = BASE_DELAY_MS,
): typeof fetch {
  return async (input, init) => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await baseFetch(input, init);
        if (RETRY_STATUS_CODES.has(response.status) && attempt < maxRetries) {
          const retryAfterHeader = response.headers.get("retry-after");
          const retryAfterMs = retryAfterHeader
            ? Number(retryAfterHeader) * 1000
            : NaN;
          const delayMs =
            Number.isFinite(retryAfterMs) && retryAfterMs > 0
              ? Math.min(retryAfterMs, 10_000)
              : baseDelayMs * 2 ** attempt;
          await sleep(delayMs);
          continue;
        }
        return response;
      } catch (error) {
        lastError = error;
        if (attempt >= maxRetries) {
          throw error;
        }
        await sleep(baseDelayMs * 2 ** attempt);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("LLM request failed after retries");
  };
}

function getApiKeyForProvider(provider: LlmProviderName): string {
  if (provider === "google") {
    return (
      process.env.GEMINI_API_KEY?.trim() ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
      ""
    );
  }
  return process.env.GROQ_API_KEY?.trim() || "";
}

function parseProviderName(raw: string): LlmProviderName {
  const lower = raw.trim().toLowerCase();
  if (lower === "google" || lower === "gemini") return "google";
  if (lower === "groq") return "groq";
  throw new AppError(
    500,
    "LLM_CONFIG_ERROR",
    `Unsupported LLM provider "${raw}". Use "google" or "groq".`,
  );
}

export function resolveLlmConfig(override?: {
  provider?: string;
  model?: string;
}): ResolvedLlmConfig {
  const rawProvider =
    override?.provider?.trim() || process.env.LLM_PROVIDER?.trim() || "";
  const googleKey = getApiKeyForProvider("google");
  const groqKey = getApiKeyForProvider("groq");

  let provider: LlmProviderName;
  if (rawProvider) {
    provider = parseProviderName(rawProvider);
  } else if (googleKey) {
    provider = "google";
  } else if (groqKey) {
    provider = "groq";
  } else {
    throw new AppError(
      500,
      "LLM_CONFIG_ERROR",
      "No LLM API key configured. Set GEMINI_API_KEY or GROQ_API_KEY.",
    );
  }

  const apiKey = getApiKeyForProvider(provider);
  if (!apiKey) {
    throw new AppError(
      500,
      "LLM_CONFIG_ERROR",
      provider === "google"
        ? "GEMINI_API_KEY is required when provider=google"
        : "GROQ_API_KEY is required when provider=groq",
    );
  }

  const modelId =
    override?.model?.trim() ||
    process.env.LLM_MODEL?.trim() ||
    DEFAULT_MODELS[provider];
  return { provider, modelId, apiKey };
}

export function resolveFallbackLlmConfig(
  primaryProvider: LlmProviderName,
): ResolvedLlmConfig | null {
  const rawFallback = process.env.LLM_FALLBACK_PROVIDER?.trim();
  if (!rawFallback) {
    return null;
  }
  const provider = parseProviderName(rawFallback);
  if (provider === primaryProvider && !process.env.LLM_FALLBACK_MODEL?.trim()) {
    return null;
  }
  const apiKey = getApiKeyForProvider(provider);
  if (!apiKey) {
    return null;
  }
  const modelId =
    process.env.LLM_FALLBACK_MODEL?.trim() || DEFAULT_MODELS[provider];
  return { provider, modelId, apiKey };
}

export function createLanguageModel(
  config: ResolvedLlmConfig,
  baseFetch: typeof fetch = fetch,
): LanguageModel {
  const retryingFetch = createRetryingFetch(baseFetch);

  if (config.provider === "google") {
    const google = createGoogleGenerativeAI({
      apiKey: config.apiKey,
      fetch: retryingFetch,
    });
    return google(config.modelId);
  }

  const groq = createGroq({
    apiKey: config.apiKey,
    fetch: retryingFetch,
  });
  return groq(config.modelId);
}

export function getLanguageModel(override?: {
  provider?: string;
  model?: string;
}): LanguageModel {
  return createLanguageModel(resolveLlmConfig(override));
}
