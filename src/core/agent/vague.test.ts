import { describe, expect, it } from "vitest";
import {
  formatVagueClarificationQuestion,
  isVagueFirstTurnMessage,
  type CityCatalogVocabulary,
} from "./vague";

const delhiVocab: CityCatalogVocabulary = {
  availableCuisines: ["Chinese", "North Indian", "South Indian", "Street Food"],
  catalogTokens: new Set([
    "biryani",
    "dosa",
    "paneer",
    "masala",
    "tikka",
    "chole",
    "bhature",
    "dal",
    "makhani",
    "naan",
    "noodles",
    "manchurian",
    "prawn",
    "curry",
  ]),
};

describe("vague-request first-turn gate", () => {
  it.each([
    "something nice",
    "surprise me",
    "I'm hungry",
    "kuch accha",
  ])("triggers on vague first-turn message: %s", (message) => {
    expect(isVagueFirstTurnMessage(message, delhiVocab)).toBe(true);
  });

  it.each([
    "spicy under ₹300",
    "biryani",
    "chinese food",
    "dinner for two, veg",
    "make it two",
    "yes",
  ])("does NOT trigger on anchored or control message: %s", (message) => {
    expect(isVagueFirstTurnMessage(message, delhiVocab)).toBe(false);
  });

  it("formats a single-sentence single-question reply with up to 3 cuisines", () => {
    const en = formatVagueClarificationQuestion(
      delhiVocab.availableCuisines,
      false,
    );
    expect(en).toBe(
      "What are you in the mood for: Chinese, North Indian or South Indian?",
    );
    expect((en.match(/\?/g) ?? []).length).toBe(1);

    const hi = formatVagueClarificationQuestion(
      delhiVocab.availableCuisines,
      true,
    );
    expect(hi).toBe(
      "Aap kya khana pasand karenge: Chinese, North Indian ya South Indian?",
    );
    expect((hi.match(/\?/g) ?? []).length).toBe(1);
  });
});
