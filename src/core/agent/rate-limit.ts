import { AppError } from "../domain/errors";

export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

const DEFAULT_CONFIG: RateLimitConfig = {
  maxRequests: 20,
  windowMs: 60_000,
};

const buckets = new Map<string, number[]>();

export function checkUserRateLimit(
  userId: string,
  config: RateLimitConfig = DEFAULT_CONFIG,
  nowMs: number = Date.now(),
): void {
  const cutoff = nowMs - config.windowMs;
  const recent = (buckets.get(userId) ?? []).filter((ts) => ts > cutoff);

  if (recent.length >= config.maxRequests) {
    throw new AppError(
      429,
      "RATE_LIMITED",
      "Too many chat requests. Please wait a moment and try again.",
    );
  }

  recent.push(nowMs);
  buckets.set(userId, recent);
}

export function resetRateLimitsForTest(): void {
  buckets.clear();
}
