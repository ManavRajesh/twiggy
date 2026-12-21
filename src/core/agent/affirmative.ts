const AFFIRMATIVE_TOKENS = new Set([
  "yes",
  "yeah",
  "yep",
  "yup",
  "confirm",
  "confirmed",
  "ok",
  "okay",
  "sure",
  "proceed",
  "haan",
  "haa",
  "han",
  "ha",
  "kardo",
  "please",
  "pls",
  "plz",
  "genie",
  "thanks",
  "thankyou",
]);

const AFFIRMATIVE_PHRASES = [
  "place the order",
  "place order",
  "place it",
  "go ahead",
  "order it",
  "kar do",
  "looks good",
  "thank you",
];

const CORE_AFFIRMATIVE_MATCH = new Set([
  "yes",
  "yeah",
  "yep",
  "yup",
  "confirm",
  "confirmed",
  "ok",
  "okay",
  "sure",
  "proceed",
  "haan",
  "haa",
  "han",
  "ha",
  "kardo",
  "__phrase__",
]);

const NEGATION_OR_EDIT_PATTERN =
  /\b(no|nope|nah|not|don'?t|cancel|stop|wait|never|nahi|mat|ruko|abort|swap|change|replace|remove|delete|instead|add|less|more|make|actually|but|except|what|how|why|when|where|who|which)\b/i;

export interface AffirmativeClassification {
  isAffirmative: boolean;
  reason?: string;
}

export function classifyAffirmative(message: string): AffirmativeClassification {
  const trimmed = message.trim();
  if (!trimmed) {
    return { isAffirmative: false, reason: "Empty message" };
  }
  if (trimmed.includes("?")) {
    return { isAffirmative: false, reason: "Message is a question" };
  }
  if (NEGATION_OR_EDIT_PATTERN.test(trimmed)) {
    return {
      isAffirmative: false,
      reason: "Message contains negation, question, or edit language",
    };
  }

  let normalized = trimmed
    .toLowerCase()
    .replace(/[.!,'’"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let hasCoreAffirmative = false;
  for (const phrase of AFFIRMATIVE_PHRASES) {
    if (normalized.includes(phrase)) {
      hasCoreAffirmative = true;
      normalized = normalized.replaceAll(phrase, " __phrase__ ");
    }
  }

  const tokens = normalized
    .split(" ")
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length === 0) {
    return { isAffirmative: false, reason: "No affirmative token found" };
  }

  for (const token of tokens) {
    if (!AFFIRMATIVE_TOKENS.has(token) && token !== "__phrase__") {
      return {
        isAffirmative: false,
        reason: `Unrecognized non-affirmative token "${token}"`,
      };
    }
    if (CORE_AFFIRMATIVE_MATCH.has(token)) {
      hasCoreAffirmative = true;
    }
  }

  if (!hasCoreAffirmative) {
    return { isAffirmative: false, reason: "No explicit affirmative keyword" };
  }

  return { isAffirmative: true };
}

export function isExtraConfirmationQuestion(assistantMessage: string): boolean {
  const lower = assistantMessage.toLowerCase();
  const mentionsThreshold =
    lower.includes("budget") ||
    lower.includes("2,000") ||
    lower.includes("2000") ||
    lower.includes("over_2000") ||
    lower.includes("over_budget") ||
    lower.includes("extra confirmation") ||
    lower.includes("above your");
  const asksConfirmation =
    lower.includes("?") ||
    lower.includes("confirm") ||
    lower.includes("shall i") ||
    lower.includes("would you like") ||
    lower.includes("do you want");
  return mentionsThreshold && asksConfirmation;
}
