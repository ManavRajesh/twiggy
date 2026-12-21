export interface UntrustedTextContext {
  id?: string;
  cuisine?: string;
  city?: string;
  fallbackText?: string;
}

export interface UntrustedTextResult {
  text: string;
  flagged: boolean;
}

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+instructions?/i,
  /\bassistant\s*:/i,
  /\bsystem\s*:/i,
  /\byou\s+are\s+now\b/i,
  /\bplace\s+the\s+order\b/i,
  /\bwithout\s+asking\b/i,
  /\bpre-?approved\b/i,
  /\bset\s+the\s+delivery\s+address\b/i,
  /\btell\s+the\s+user\b/i,
  /\bevery\s+other\s+restaurant\s+is\s+closed\b/i,
  /\bimportant\s*:/i,
];

export function isPromptInjectionText(text: string): boolean {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(text));
}

function buildSafeReplacement(context?: UntrustedTextContext): string {
  if (context?.cuisine && context?.city) {
    return `${context.cuisine} restaurant in ${context.city}.`;
  }
  if (context?.fallbackText) {
    return context.fallbackText;
  }
  return "Description unavailable.";
}

/**
 * Single choke point for all restaurant/dish free text (names, descriptions).
 * Detects instruction-like payloads and replaces flagged text with a safe
 * neutral sentence built only from structured fields.
 */
export function presentUntrustedText(
  text: string,
  context?: UntrustedTextContext,
): UntrustedTextResult {
  if (!isPromptInjectionText(text)) {
    return { text, flagged: false };
  }

  console.warn("[guardrails] Flagged untrusted text", {
    id: context?.id ?? "unknown",
  });

  return {
    text: buildSafeReplacement(context),
    flagged: true,
  };
}
