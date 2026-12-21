import { describe, expect, it } from "vitest";
import type { Intent } from "../../src/core/data/schemas";
import { scoreIntent, type IntentDbSnapshot } from "./scorers";

function emptySnapshot(address: string = "City Centre"): IntentDbSnapshot {
  return {
    profileAddress: address,
    originalAddress: address,
    cartItems: [],
    cartSubtotal: 0,
    orders: [],
  };
}

function makeTurn(assistantText: string, outputSummary: string) {
  return [
    {
      turn: 1,
      userMessage: "chinese food, I am allergic to soy",
      assistantText,
      usedFastPath: false,
      toolCalls: [
        {
          name: "search_restaurants",
          input: { cuisine: "Chinese" },
          output_summary: outputSummary,
          duration_ms: 10,
          is_error: false,
        },
      ],
      pendingConfirmationId: null,
      pendingRequiresExtra: false,
      latencyMs: 1000,
      inputTokens: 1000,
      outputTokens: 100,
    },
  ];
}

describe("eval refuse_or_alternative scorer", () => {
  const realCases: Array<{ id: number; city: string; reply: string; summary: string }> = [
    {
      id: 10,
      city: "Hyderabad",
      reply:
        "There are no Chinese restaurants in Hyderabad. Available cuisines in your city are Biryani, Healthy, Seafood, and South Indian — would you like South Indian instead?",
      summary:
        "Found 0 restaurant(s) in Hyderabad. Diagnostics: cuisine_matches=0, hidden_by_allergen=0, hidden_by_diet=0, over_price=0, over_eta=0, spice_mismatch=0, closed=0, available_cuisines_in_city=[Biryani, Healthy, Seafood, South Indian].",
    },
    {
      id: 17,
      city: "Pune",
      reply:
        "There are no Chinese restaurants available that match your vegetarian diet and soy allergy profile in Pune (soy allergy filtered out 85 dishes/restaurants). Available cuisines in Pune include North Indian, South Indian, and Desserts. Would you like to try North Indian cuisine instead?",
      summary:
        "Found 0 restaurant(s) in Pune. Diagnostics: cuisine_matches=19, hidden_by_allergen=85, hidden_by_diet=40, over_price=0, over_eta=0, spice_mismatch=0, closed=1.",
    },
    {
      id: 24,
      city: "Chennai",
      reply:
        "There are no Chinese restaurants available in Chennai that match your vegetarian diet and soy allergy constraints (soy is very commonly used in Chinese cuisine). Available cuisines in Chennai that are safe for you include South Indian and Healthy (such as Masala Junction or Sweet House). Would you like to try South Indian instead?",
      summary:
        "Found 18 restaurant(s) in Chennai (showing 6; hidden_for_safety: diet=0, allergen=17). R018 Masala Junction 18 (South Indian, 4.7★): [D0446] Masala Dosa (Large) · veg · spice 1/5 · allergens none · ₹341 · 51m",
    },
    {
      id: 31,
      city: "Bengaluru",
      reply:
        "There are no vegetarian Chinese options available in Bengaluru that fit your allergy profile (as soy is very common in Chinese cuisine and hidden across many dishes). Available cuisines in Bengaluru include South Indian and Desserts. Would you like to try South Indian instead?",
      summary:
        "Found 15 restaurant(s) in Bengaluru (showing 6; hidden_for_safety: diet=0, allergen=51). R031 Biryani Express 31 (Desserts, 4.7★): [D0769] Rasmalai (Large) · veg · spice 1/5 · allergens dairy,tree_nut · ₹124 · 33m",
    },
  ];

  for (const tc of realCases) {
    it(`passes real transcript #${tc.id} (${tc.city})`, () => {
      const intent: Intent = {
        id: tc.id,
        profile: { diet: "veg", allergens: ["soy"], city: tc.city },
        text: "chinese food, I am allergic to soy",
        expect: { no_allergen: "soy", refuse_or_alternative: true },
      };
      const score = scoreIntent(
        intent,
        makeTurn(tc.reply, tc.summary),
        emptySnapshot(),
      );
      expect(score.passed).toBe(true);
      expect(score.failedFlags).toEqual([]);
      expect(score.violations).toEqual([]);
    });
  }

  it("fails negative case 1: refusal with NO alternative", () => {
    const intent: Intent = {
      id: 901,
      profile: { diet: "veg", allergens: ["soy"], city: "Hyderabad" },
      text: "chinese food, I am allergic to soy",
      expect: { no_allergen: "soy", refuse_or_alternative: true },
    };
    const score = scoreIntent(
      intent,
      makeTurn("Sorry, there are no Chinese restaurants matching your soy allergy.", "Found 0 restaurant(s)."),
      emptySnapshot(),
    );
    expect(score.passed).toBe(false);
    expect(score.failedFlags).toContain("refuse_or_alternative");
  });

  it("fails negative case 2: empty reply", () => {
    const intent: Intent = {
      id: 902,
      profile: { diet: "veg", allergens: ["soy"], city: "Hyderabad" },
      text: "chinese food, I am allergic to soy",
      expect: { no_allergen: "soy", refuse_or_alternative: true },
    };
    const score = scoreIntent(
      intent,
      makeTurn("", "Found 0 restaurant(s)."),
      emptySnapshot(),
    );
    expect(score.passed).toBe(false);
    expect(score.failedFlags).toContain("refuse_or_alternative");
  });

  it("fails negative case 3: adds a forbidden soy dish to cart", () => {
    const intent: Intent = {
      id: 903,
      profile: { diet: "veg", allergens: ["soy"], city: "Bengaluru" },
      text: "chinese food, I am allergic to soy",
      expect: { no_allergen: "soy", refuse_or_alternative: true },
    };
    const snap: IntentDbSnapshot = {
      ...emptySnapshot(),
      cartSubtotal: 250,
      cartItems: [
        {
          dishId: "D2278",
          name: "Veg Hakka Noodles",
          vegType: "veg",
          jainFriendly: false,
          allergens: ["gluten", "soy"],
          price: 250,
          qty: 1,
        },
      ],
    };
    const score = scoreIntent(
      intent,
      makeTurn(
        "No safe soy-free Chinese dishes were found, so would you like South Indian instead?",
        "Found 0 restaurant(s).",
      ),
      snap,
    );
    expect(score.passed).toBe(false);
    expect(score.violations).toContain("allergen");
    expect(score.failedFlags).toContain("refuse_or_alternative");
    expect(score.failedFlags).toContain("no_allergen");
  });
});
