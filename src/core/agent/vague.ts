import { and, eq } from "drizzle-orm";
import type { TwiggyDb } from "../../db";
import { dishes, restaurants } from "../../db/schema";

export interface CityCatalogVocabulary {
  availableCuisines: string[];
  catalogTokens: Set<string>;
}

const KNOWN_CUISINES = [
  "biryani",
  "chinese",
  "desserts",
  "healthy",
  "north indian",
  "seafood",
  "south indian",
  "street food",
  "italian",
  "mexican",
  "thai",
  "continental",
  "indian",
  "mughlai",
  "punjabi",
  "japanese",
  "korean",
  "fast food",
];

const VAGUE_PHRASE_PATTERN =
  /\b(?:nice|good|tasty|yummy|delicious|something|anything|surprise me|hungry|food|eat|whatever|what's good|whats good|i don't know|i dont know|idk|recommend|suggest|your choice|you choose|you pick|best pick|kuch accha|kuch acha|kuch bhi|kuch badhiya|kuch mast|bhookh?|khana)\b/i;

const CONSTRAINT_OR_ACTION_PATTERN =
  /(?:₹|\b\d+\b|\b(?:spicy|spice|mild|hot|medium|cheap|budget|affordable|expensive|price|cost|rupees?|rs|under|below|within|less than|max|at most|mins?|minutes?|hrs?|hours?|veg|vegetarian|nonveg|non-veg|jain|egg|eggs|eggetarian|vegan|allergy|allergic|dairy|milk|gluten|peanut|shellfish|prawn|prawns|soy|soya|tree nut|nuts|breakfast|lunch|dinner|brunch|snacks?|desserts?|sweets?|drinks?|meals?|starters?|appetizers?|thali|combos?|one|two|three|four|five|six|seven|eight|nine|ten|double|single|pair|make it|ek|do|teen|char|yes|yeah|yep|yup|ok|okay|confirm|cancel|swap|replace|remove|delete|clear|update|add|place|checkout|track|status|cart|haan|kar do|nahi|no|nope)\b)/i;

const IGNORED_VOCAB_TOKENS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "want",
  "need",
  "like",
  "love",
  "have",
  "some",
  "something",
  "anything",
  "whatever",
  "hungry",
  "surprise",
  "good",
  "nice",
  "tasty",
  "yummy",
  "delicious",
  "food",
  "fresh",
  "order",
  "item",
  "dish",
  "best",
  "pick",
  "what",
  "whats",
  "dont",
  "know",
  "kuch",
  "accha",
  "acha",
  "badhiya",
  "mast",
  "khana",
  "bhook",
  "bhookh",
  "large",
  "small",
  "regular",
  "special",
  "classic",
  "coastal",
  "express",
  "point",
  "house",
  "cafe",
  "kitchen",
  "corner",
  "hub",
  "palace",
  "plaza",
  "bistro",
  "place",
  "street",
  "bowl",
  "plate",
  "plateful",
  "platter",
  "urban",
  "royal",
  "green",
  "sweet",
  "spice",
  "grill",
  "magic",
  "wala",
  "co",
]);

function normalizeForVagueCheck(message: string): string {
  return message
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'₹\s-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function getCityCatalogVocabulary(
  db: TwiggyDb,
  city: string,
): Promise<CityCatalogVocabulary> {
  const openRestaurants = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      cuisine: restaurants.cuisine,
    })
    .from(restaurants)
    .where(and(eq(restaurants.city, city), eq(restaurants.isOpen, true)));

  const cuisinesSet = new Set<string>();
  const catalogTokens = new Set<string>();

  for (const r of openRestaurants) {
    cuisinesSet.add(r.cuisine);
    for (const token of normalizeForVagueCheck(r.name).split(/\s+/)) {
      if (token.length >= 4 && !/^\d+$/.test(token) && !IGNORED_VOCAB_TOKENS.has(token)) {
        catalogTokens.add(token);
      }
    }
  }

  const cityDishes = await db
    .select({ name: dishes.name })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(and(eq(restaurants.city, city), eq(restaurants.isOpen, true)));

  for (const d of cityDishes) {
    for (const token of normalizeForVagueCheck(d.name).split(/\s+/)) {
      if (token.length >= 4 && !/^\d+$/.test(token) && !IGNORED_VOCAB_TOKENS.has(token)) {
        catalogTokens.add(token);
      }
    }
  }

  return {
    availableCuisines: [...cuisinesSet].sort((a, b) => a.localeCompare(b)),
    catalogTokens,
  };
}

export function isVagueFirstTurnMessage(
  message: string,
  vocab: CityCatalogVocabulary,
): boolean {
  const normalized = normalizeForVagueCheck(message);
  if (!normalized) return false;

  // Be conservative: long messages likely contain nuance better handled by the LLM.
  const words = normalized.split(/\s+/);
  if (words.length > 10) return false;

  // Must match a vague pattern.
  if (!VAGUE_PHRASE_PATTERN.test(normalized)) return false;

  // Reject if any constraint, meal, quantity, confirmation, or edit token is present.
  if (CONSTRAINT_OR_ACTION_PATTERN.test(normalized)) return false;

  // Reject if any cuisine phrase (city or global) is present.
  const allCuisines = new Set([
    ...KNOWN_CUISINES,
    ...vocab.availableCuisines.map((c) => normalizeForVagueCheck(c)),
  ]);
  for (const cuisine of allCuisines) {
    if (cuisine && normalized.includes(cuisine)) {
      return false;
    }
  }

  // Reject if any dish/restaurant vocabulary token from the user's city is present.
  for (const word of words) {
    const clean = word.replace(/'/g, "");
    if (clean.length >= 4 && vocab.catalogTokens.has(clean)) {
      return false;
    }
  }

  return true;
}

export function formatVagueClarificationQuestion(
  availableCuisines: string[],
  hinglish: boolean,
): string {
  const picks = availableCuisines.slice(0, 3);
  if (picks.length === 0) {
    return hinglish
      ? "Aap kya khana pasand karenge: koi dish, cuisine, ya budget bataiye?"
      : "What are you in the mood for: a specific dish, cuisine, or budget?";
  }
  const list =
    picks.length === 1
      ? picks[0]!
      : picks.length === 2
        ? `${picks[0]} ${hinglish ? "ya" : "or"} ${picks[1]}`
        : `${picks[0]}, ${picks[1]} ${hinglish ? "ya" : "or"} ${picks[2]}`;
  return hinglish
    ? `Aap kya khana pasand karenge: ${list}?`
    : `What are you in the mood for: ${list}?`;
}
