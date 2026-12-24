import { describe, expect, it } from "vitest";
import { EvalRequestLimiter } from "./request-limiter";
import {
  isEvalReportValid,
  isEvalRunValid,
  retryIntentWithCooldown,
} from "./retry";

describe("eval provider request pacing", () => {
  it("paces a rate-limiting mock provider and completes without infra errors", async () => {
    let now = 0;
    const arrivals: number[] = [];
    const mockProvider: typeof fetch = async () => {
      while (arrivals.length > 0 && arrivals[0]! <= now - 100) {
        arrivals.shift();
      }
      if (arrivals.length >= 2) {
        return new Response("rate limited", { status: 429 });
      }
      arrivals.push(now);
      return new Response("ok", { status: 200 });
    };
    const limiter = new EvalRequestLimiter({
      rpm: 2,
      tpm: 0,
      windowMs: 100,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      baseFetch: mockProvider,
    });

    const statuses: string[] = [];
    for (let intent = 0; intent < 4; intent++) {
      const { result } = await retryIntentWithCooldown(
        async () => {
          const response = await limiter.fetch("https://mock.test", {
            method: "POST",
            body: JSON.stringify({ intent }),
          });
          return {
            result: {
              status: response.ok ? "pass" as const : "infra_error" as const,
              error: response.ok ? undefined : `HTTP ${response.status}`,
            },
            hitDailyQuota: false,
          };
        },
        {
          maxCooldownCycles: 3,
          cooldownMs: () => 10,
          sleep: async (ms) => {
            now += ms;
          },
        },
      );
      statuses.push(result.status);
    }

    const infraErrors = statuses.filter((status) => status === "infra_error").length;
    expect(statuses).toEqual(["pass", "pass", "pass", "pass"]);
    expect(infraErrors).toBe(0);
    expect(isEvalRunValid(infraErrors, statuses.length)).toBe(true);
  });

  it("exhausts three cooldown cycles and leaves an always-failing run invalid", async () => {
    let attempts = 0;
    const mockProvider: typeof fetch = async () => {
      attempts++;
      return new Response("unavailable", { status: 503 });
    };
    const limiter = new EvalRequestLimiter({
      rpm: 10,
      tpm: 0,
      baseFetch: mockProvider,
    });
    const outcome = await retryIntentWithCooldown(
      async () => {
        const response = await limiter.fetch("https://mock.test", {
          method: "POST",
          body: "{}",
        });
        return {
          result: {
            status: response.ok ? "pass" as const : "infra_error" as const,
            error: response.ok ? undefined : `HTTP ${response.status}`,
          },
          hitDailyQuota: false,
        };
      },
      {
        maxCooldownCycles: 3,
        cooldownMs: () => 1,
        sleep: async () => {},
      },
    );

    expect(attempts).toBe(4);
    expect(outcome.result.status).toBe("infra_error");
    expect(outcome.cooldownCycles).toBe(3);
    expect(isEvalRunValid(1, 1)).toBe(false);
  });

  it("rejects runtime-error-only results when no provider actually answered", () => {
    expect(
      isEvalReportValid({
        infraErrorCount: 0,
        runtimeErrorCount: 4,
        skippedCount: 0,
        total: 4,
        providersUsed: [],
      }),
    ).toBe(false);
  });
});
