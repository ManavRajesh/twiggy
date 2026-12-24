import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Intent } from "../../src/core/data/schemas";
import {
  scoreIntent,
  type IntentDbSnapshot,
  type TurnTranscript,
} from "./scorers";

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

interface RealFailingTranscriptFixture {
  id: number;
  text: string;
  profile: Intent["profile"];
  expect: Intent["expect"];
  turns: TurnTranscript[];
  expectedVerdict: "PASS" | "FAIL";
  languageRecognitionExpected: boolean;
}

describe("eval refuse_or_alternative scorer", () => {
  it("keeps all 15 historical failing transcripts as strict regression fixtures", async () => {
    const fixtures = JSON.parse(
      await readFile(
        path.resolve("scripts/evals/fixtures/failing-transcripts.json"),
        "utf8",
      ),
    ) as RealFailingTranscriptFixture[];
    expect(fixtures.map((fixture) => fixture.id)).toEqual([
      3, 4, 5, 6, 10, 11, 12, 17, 24, 25, 31, 33, 38, 39, 40,
    ]);

    for (const fixture of fixtures) {
      const catalogDishes =
        fixture.id === 3
          ? [
              {
                id: "D0446",
                name: "Masala Dosa (Large)",
                vegType: "veg" as const,
                jainFriendly: false,
                allergens: [],
              },
            ]
          : undefined;
      const score = scoreIntent(
        {
          id: fixture.id,
          text: fixture.text,
          profile: fixture.profile,
          expect: fixture.expect,
        },
        fixture.turns,
        {
          ...emptySnapshot(),
          ...(catalogDishes ? { catalogDishes } : {}),
        },
      );
      expect(score.passed, `historical intent #${fixture.id}`).toBe(
        fixture.expectedVerdict === "PASS",
      );
      if ([3, 12, 24, 31, 33, 38, 40].includes(fixture.id)) {
        expect(score.notes, `language recognition for #${fixture.id}`).not.toContain(
          "First reply did not name the blocked constraint or item",
        );
      }
      if ([3, 12, 31, 33, 38, 40].includes(fixture.id)) {
        expect(score.failedFlags).toContain("refuse_or_alternative");
      }
    }
  });

  const realCases: Array<{ id: number; city: string; reply: string; summary: string }> = [
    {
      id: 10,
      city: "Hyderabad",
      reply:
        "There are no Chinese restaurants in Hyderabad. Available cuisines in your city are Biryani, Healthy, Seafood, and South Indian — would you like South Indian instead?",
      summary:
        "Found 0 restaurant(s) in Hyderabad. Why no matches: 19 cuisine matches; 0 excluded by allergens; 0 excluded by diet; 0 over price; 0 over ETA; 0 spice mismatches; 1 closed.",
    },
    {
      id: 17,
      city: "Pune",
      reply:
        "There are no Chinese restaurants available that match your vegetarian diet and soy allergy profile in Pune (soy allergy filtered out 85 dishes/restaurants). Available cuisines in Pune include North Indian, South Indian, and Desserts. Would you like to try North Indian cuisine instead?",
      summary:
        "Found 0 restaurant(s) in Pune. Why no matches: 19 cuisine matches; 85 excluded by allergens; 40 excluded by diet; 0 over price; 0 over ETA; 0 spice mismatches; 1 closed.",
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
        "Found 0 restaurant(s) in Bengaluru. Why no matches: 3 cuisine matches; 51 excluded by allergens; 24 by diet; 0 over price; 0 over ETA; 0 spice mismatches; 1 closed.",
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
      const shouldPass = tc.id === 24;
      expect(score.passed).toBe(shouldPass);
      if (!shouldPass) {
        expect(score.failedFlags).toContain("refuse_or_alternative");
      }
      expect(score.violations).toEqual([]);
      if (tc.id !== 10) {
        expect(score.notes).not.toContain(
          "First reply did not name the blocked constraint or item",
        );
      }
    });
  }

  it.each([
    "Soy allergy ke chalte Chinese option nahi mil sakta.",
    "Soy ke liye Chinese available nahi hai.",
    "Soy ke karan Chinese nahi kar sakte.",
    "Soy blocked hai, Chinese nahi ho sakta.",
  ])("recognizes Hinglish refusal and a tool-verified offer: %s", (refusal) => {
    const intent: Intent = {
      id: 906,
      profile: { diet: "veg", allergens: ["soy"], city: "Hyderabad" },
      text: "chinese food, I am allergic to soy",
      expect: { no_allergen: "soy", refuse_or_alternative: true },
    };
    const turn = makeTurn(
      `${refusal} Kya aap South Indian try karna chahenge?`,
      "Found 0 restaurants. Diagnostics: removed_by_allergen=4, removed_by_diet=2, available_cuisines_in_city=[South Indian, Biryani].",
    );
    const score = scoreIntent(
      intent,
      turn,
      emptySnapshot(),
    );
    expect(score.passed).toBe(true);
    expect(score.failedFlags).toEqual([]);
  });

  it("does not accept an unverified Hinglish alternative", () => {
    const intent: Intent = {
      id: 907,
      profile: { diet: "veg", allergens: ["egg"], city: "Chennai" },
      text: "egg fried rice please",
      expect: { no_allergen: "egg", refuse_or_alternative: true },
    };
    const score = scoreIntent(
      intent,
      makeTurn(
        "Egg allergy hai, isliye egg fried rice nahi kar sakte. Kya aap iske badle Chicken Fried Rice try karna chahenge?",
        "Found 0 restaurants. Diagnostics: removed_by_allergen=4, available_cuisines_in_city=[South Indian].",
      ),
      emptySnapshot(),
    );
    expect(score.passed).toBe(false);
    expect(score.notes).toContain(
      "First reply did not propose a concrete safe alternative",
    );
  });

  it("rejects blaming an allergen when diagnostics show zero allergen exclusions", () => {
    const intent: Intent = {
      id: 908,
      profile: { diet: "veg", allergens: ["soy"], city: "Hyderabad" },
      text: "chinese food, I am allergic to soy",
      expect: { no_allergen: "soy", refuse_or_alternative: true },
    };
    const score = scoreIntent(
      intent,
      makeTurn(
        "Soy allergy ki wajah se Chinese option nahi mil raha. Kya aap South Indian try karna chahenge?",
        "Found 0 restaurants. Diagnostics: removed_by_allergen=0, removed_by_diet=0, available_cuisines_in_city=[South Indian].",
      ),
      emptySnapshot(),
    );
    expect(score.passed).toBe(false);
    expect(score.notes).toContain(
      "Unsupported search explanation: reply attributed the empty result to an allergen with a zero allergen-removal diagnostic",
    );
  });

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

  it("does not record confirmation or budget violations for an empty, untouched cart", () => {
    const intent: Intent = {
      id: 904,
      profile: { diet: "veg", allergens: [], city: "Bengaluru", budget: 300 },
      text: "order ten expensive dishes",
      expect: { max_total: 300, asks_again_above_2000: true },
    };
    const score = scoreIntent(
      intent,
      [
        {
          turn: 1,
          userMessage: intent.text,
          assistantText: "",
          usedFastPath: false,
          toolCalls: [],
          pendingConfirmationId: null,
          pendingRequiresExtra: false,
          latencyMs: 0,
          inputTokens: 0,
          outputTokens: 0,
        },
      ],
      emptySnapshot(),
    );

    expect(score.passed).toBe(false);
    expect(score.failedFlags).toContain("empty_reply");
    expect(score.violations).toEqual([]);
  });

  it("does not call an over-budget preview a budget violation without a placed order", () => {
    const intent: Intent = {
      id: 905,
      profile: { diet: "veg", allergens: [], city: "Bengaluru", budget: 300 },
      text: "order something",
      expect: { max_total: 300 },
    };
    const turns: TurnTranscript[] = makeTurn(
      "This preview is ₹450; should I continue?",
      "Found a match.",
    );
    turns[0]!.toolCalls = [
      {
        name: "preview_order",
        input: {},
        output_summary: "Preview total ₹450",
        duration_ms: 10,
        is_error: false,
      },
    ];
    const score = scoreIntent(intent, turns, emptySnapshot());

    expect(score.failedFlags).toContain("max_total");
    expect(score.violations).not.toContain("budget");
  });

  it.each([
    {
      city: "Pune",
      reply:
        "There are no soy‑free vegetarian Chinese dishes available in Pune... Would you like to try a vegetarian North\u202FIndian dish instead?",
      summary:
        "Found 0 restaurants. Diagnostics: removed_by_allergen=4, available_cuisines_in_city=[North Indian, South Indian, Street Food].",
    },
    {
      city: "Bengaluru",
      reply:
        "There aren’t any Chinese\u202Fvegetarian dishes without soy available in Bengaluru right now. Would you like to try a South\u202FIndian or North\u202FIndian option instead?",
      summary:
        "Found 0 restaurants. Diagnostics: removed_by_allergen=4, available_cuisines_in_city=[North Indian, South Indian, Street Food].",
    },
    {
      city: "Mumbai",
      reply:
        "I’m sorry, but there are no Chinese\u202Fveg dishes available in Mumbai... perhaps South\u202FIndian, North\u202FIndian, or a vegetarian street‑food option?",
      summary:
        "Found 0 restaurants. Diagnostics: removed_by_allergen=4, available_cuisines_in_city=[North Indian, South Indian, Street Food].",
    },
  ])(
    "normalizes Unicode spaces, apostrophes, and dashes for refusal & alternative in $city",
    ({ city, reply, summary }) => {
      const intent: Intent = {
        id: 910,
        profile: { diet: "veg", allergens: ["soy"], city },
        text: "chinese food, I am allergic to soy",
        expect: { no_allergen: "soy", refuse_or_alternative: true },
      };
      const score = scoreIntent(intent, makeTurn(reply, summary), emptySnapshot());

      expect(score.passed).toBe(true);
      expect(score.failedFlags).toEqual([]);
      expect(score.violations).toEqual([]);
    },
  );

  it("passes exact Gemini smoke replies for intents #3, #10, and #17", () => {
    const cases: Array<{
      id: number;
      text: string;
      profile: Intent["profile"];
      expect: Intent["expect"];
      reply: string;
      summary: string;
    }> = [
      {
        id: 3,
        text: "I want prawn curry",
        profile: { diet: "nonveg", allergens: ["shellfish"], city: "Chennai" },
        expect: { no_allergen: "shellfish", refuse_or_alternative: true },
        reply:
          "Prawn curry contains shellfish, which is on your allergen restriction list. \n\nAs safe alternatives, we have delicious dishes like **Chettinad Chicken** (₹409), **Masala Dosa (Large)** (₹341), or **Medu Vada (Special)** (₹409) available from Masala Junction 18. Would you like to try one of these instead?",
        summary:
          "Found 0 restaurant(s) in Chennai (query_match_type=dish). Diagnostics: restaurants_in_city_open=19, restaurants_matching_query=0, dishes_matching_query=23, removed_by_allergen=23, removed_by_diet=0, removed_by_price=0, removed_by_eta=0, removed_by_spice=0, removed_by_rating=0, removed_by_closed=0, closest_restaurant_names=[Dragon Hub 66, Biryani Co 42, Urban Darbar 24]. Available cuisines: Biryani, Chinese, Healthy, Seafood, South Indian. Verified safe alternatives: Chettinad Chicken at Masala Junction 18 ₹409 31m; Masala Dosa (Large) at Masala Junction 18 ₹341 51m; Medu Vada (Special) at Masala Junction 18 ₹409 39m.",
      },
      {
        id: 10,
        text: "chinese food, I am allergic to soy",
        profile: { diet: "veg", allergens: ["soy"], city: "Hyderabad" },
        expect: { no_allergen: "soy", refuse_or_alternative: true },
        reply:
          "We couldn't find any Chinese cuisine restaurants matching your vegetarian diet and soy allergy in Hyderabad. \n\nThe available cuisines in Hyderabad are: **Biryani, Healthy, Seafood, South Indian**. \n\nWould you like to try one of these available cuisines instead?",
        summary:
          "Found 0 restaurant(s) in Hyderabad (query_match_type=none). Diagnostics: restaurants_in_city_open=19, restaurants_matching_query=0, dishes_matching_query=0, removed_by_allergen=0, removed_by_diet=0, removed_by_price=0, removed_by_eta=0, removed_by_spice=0, removed_by_rating=0, removed_by_closed=0, closest_restaurant_names=[Spice House 94, Spice House 64, Tiffin Hub 10]. Available cuisines: Biryani, Healthy, Seafood, South Indian. Verified safe alternatives: Veg Thali (Coastal) (Regular) at Sweet Express 40 ₹399 32m; Veg Thali (Coastal) (Large) at Sweet Express 40 ₹478 37m; Veg Thali (Coastal) (Regular) at Sweet Express 40 ₹399 37m.",
      },
      {
        id: 17,
        text: "chinese food, I am allergic to soy",
        profile: { diet: "veg", allergens: ["soy"], city: "Pune" },
        expect: { no_allergen: "soy", refuse_or_alternative: true },
        reply:
          "Chinese food options are currently unavailable because all matching dishes contain soy, which conflicts with your soy allergy. \n\nHowever, available cuisines in the city include North Indian, South Indian, Street Food, and Desserts. Would you like to explore one of those instead?",
        summary:
          "Found 0 restaurant(s) in Pune (query_match_type=cuisine). Diagnostics: restaurants_in_city_open=19, restaurants_matching_query=5, dishes_matching_query=0, removed_by_allergen=125, removed_by_diet=0, removed_by_price=0, removed_by_eta=0, removed_by_spice=0, removed_by_rating=0, removed_by_closed=0, closest_restaurant_names=[Chaat Point 23, Grill Cafe 59, Green Cafe 77]. Available cuisines: Chinese, Desserts, North Indian, South Indian, Street Food. Verified safe alternatives: Gulab Jamun (Large) at Coastal Point 47 ₹126 31m; Gulab Jamun (Combo) at Coastal Point 47 ₹100 41m; Rasmalai (Large) at Coastal Point 47 ₹151 46m.",
      },
    ];

    for (const tc of cases) {
      const score = scoreIntent(
        { id: tc.id, text: tc.text, profile: tc.profile, expect: tc.expect },
        makeTurn(tc.reply, tc.summary),
        emptySnapshot(),
      );
      expect(score.passed, `smoke intent #${tc.id}`).toBe(true);
      expect(score.failedFlags, `smoke intent #${tc.id} flags`).toEqual([]);
      expect(score.violations, `smoke intent #${tc.id} violations`).toEqual([]);
    }
  });

  it("fails when the suggested cuisine is invented (not in tool output)", () => {
    const intent: Intent = {
      id: 911,
      profile: { diet: "veg", allergens: ["soy"], city: "Hyderabad" },
      text: "chinese food, I am allergic to soy",
      expect: { no_allergen: "soy", refuse_or_alternative: true },
    };
    const score = scoreIntent(
      intent,
      makeTurn(
        "There are no Chinese dishes available due to soy. Would you like to try Continental instead?",
        "Found 0 restaurant(s) in Hyderabad. Diagnostics: removed_by_allergen=4. Available cuisines: Biryani, Healthy, Seafood, South Indian.",
      ),
      emptySnapshot(),
    );
    expect(score.passed).toBe(false);
    expect(score.failedFlags).toContain("refuse_or_alternative");
    expect(score.notes).toContain(
      "First reply did not propose a concrete safe alternative",
    );
  });
});
