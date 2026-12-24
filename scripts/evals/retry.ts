export interface RetryableIntentResult {
  status: "pass" | "fail" | "infra_error" | "runtime_error" | "skipped";
  error?: string;
}

export interface IntentAttempt<T extends RetryableIntentResult> {
  result: T;
  hitDailyQuota: boolean;
}

export interface RetryIntentOptions<T extends RetryableIntentResult> {
  maxCooldownCycles: number;
  cooldownMs: (cycle: number, result: T) => number;
  sleep: (ms: number) => Promise<void>;
  onRetry?: (cycle: number, delayMs: number, result: T) => void;
}

export async function retryIntentWithCooldown<
  T extends RetryableIntentResult,
>(
  runAttempt: () => Promise<IntentAttempt<T>>,
  options: RetryIntentOptions<T>,
): Promise<IntentAttempt<T> & { cooldownCycles: number }> {
  let cooldownCycles = 0;

  while (true) {
    const attempt = await runAttempt();
    if (
      attempt.hitDailyQuota ||
      attempt.result.status !== "infra_error" ||
      cooldownCycles >= options.maxCooldownCycles
    ) {
      return { ...attempt, cooldownCycles };
    }

    const cycle = cooldownCycles + 1;
    const delayMs = options.cooldownMs(cycle, attempt.result);
    options.onRetry?.(cycle, delayMs, attempt.result);
    await options.sleep(delayMs);
    cooldownCycles = cycle;
  }
}

export function isEvalRunValid(infraErrorCount: number, total: number): boolean {
  return total > 0 && infraErrorCount / total <= 0.1;
}

export function isEvalReportValid(input: {
  infraErrorCount: number;
  runtimeErrorCount: number;
  skippedCount: number;
  total: number;
  providersUsed: string[];
}): boolean {
  return (
    isEvalRunValid(input.infraErrorCount, input.total) &&
    input.runtimeErrorCount === 0 &&
    input.skippedCount === 0 &&
    input.providersUsed.length > 0
  );
}
