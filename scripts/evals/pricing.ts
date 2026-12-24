export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  note: string;
}

/**
 * Published list-price estimates (USD per 1M tokens).
 * Actual billed cost is $0.00 when running on a free tier.
 */
export const MODEL_PRICING_USD_PER_1M: Record<string, ModelPricing> = {
  "gemini-2.5-flash": {
    inputPerMillionUsd: 0.3,
    outputPerMillionUsd: 2.5,
    note: "Google AI Studio list price estimate (free tier actual cost: $0.00)",
  },
  "gemini-2.5-flash-lite": {
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0.4,
    note: "Google AI Studio list price estimate (free tier actual cost: $0.00)",
  },
  "gemini-3.5-flash-lite": {
    inputPerMillionUsd: 0.3,
    outputPerMillionUsd: 2.5,
    note: "Google AI Studio Standard paid-tier list price; free-tier eligibility varies (https://ai.google.dev/gemini-api/docs/pricing)",
  },
  "gemini-3.8-flash": {
    inputPerMillionUsd: 0.75,
    outputPerMillionUsd: 3.75,
    note: "Google AI Studio list price estimate (free tier actual cost: $0.00)",
  },
  "llama-3.3-70b-versatile": {
    inputPerMillionUsd: 0.59,
    outputPerMillionUsd: 0.79,
    note: "Groq list price estimate (free tier actual cost: $0.00)",
  },
  "openai/gpt-oss-20b": {
    inputPerMillionUsd: 0.17,
    outputPerMillionUsd: 0.36,
    note: "Groq list price estimate (free tier actual cost: $0.00)",
  },
  // TODO: Add "openai/gpt-oss-120b" once verified from Groq's official pricing page.
  // Until configured, eval reports print "price not configured" instead of $0.
};

export function estimateCostUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): { estimatedUsd: number; pricingNote: string; matchedModel: boolean } {
  const pricing = MODEL_PRICING_USD_PER_1M[modelId];
  if (!pricing) {
    return {
      estimatedUsd: 0,
      pricingNote: `No list price configured for "${modelId}" (free tier actual cost: $0.00)`,
      matchedModel: false,
    };
  }
  const estimatedUsd =
    (inputTokens / 1_000_000) * pricing.inputPerMillionUsd +
    (outputTokens / 1_000_000) * pricing.outputPerMillionUsd;
  return {
    estimatedUsd: Number(estimatedUsd.toFixed(6)),
    pricingNote: pricing.note,
    matchedModel: true,
  };
}
