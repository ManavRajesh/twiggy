import { describe, expect, it } from "vitest";
import { estimateCostUsd } from "./pricing";

describe("eval pricing", () => {
  it("uses the published Gemini 3.5 Flash-Lite Standard prices", () => {
    expect(
      estimateCostUsd("gemini-3.5-flash-lite", 1_000_000, 1_000_000),
    ).toMatchObject({
      estimatedUsd: 2.8,
      matchedModel: true,
    });
  });
});
