interface RequestEvent {
  at: number;
  tokens: number;
}

export interface EvalRequestLimiterOptions {
  rpm: number;
  tpm: number;
  windowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  baseFetch?: typeof fetch;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bodyText(body: BodyInit | null | undefined): string {
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    );
  }
  return "";
}

function outputTokenLimit(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  for (const key of ["maxOutputTokens", "max_tokens", "max_completion_tokens"]) {
    const candidate = record[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return Math.max(0, candidate);
    }
  }
  return Math.max(
    outputTokenLimit(record.generationConfig),
    outputTokenLimit(record.generation_config),
  );
}

export function estimateProviderRequestTokens(
  body: BodyInit | null | undefined,
): number {
  const text = bodyText(body);
  let outputTokens = 1_024;
  try {
    outputTokens = outputTokenLimit(JSON.parse(text)) || outputTokens;
  } catch {
    // Unknown request formats use a conservative default output allowance.
  }
  const inputTokens = Math.ceil(new TextEncoder().encode(text).length / 4);
  return Math.max(1, inputTokens + outputTokens);
}

export class EvalRequestLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalRequestLimitError";
  }
}

export class EvalRequestLimiter {
  private readonly events: RequestEvent[] = [];
  private readonly rpm: number;
  private readonly tpm: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseFetch: typeof fetch;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: EvalRequestLimiterOptions) {
    this.rpm = options.rpm;
    this.tpm = options.tpm;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? sleep;
    this.baseFetch = options.baseFetch ?? fetch;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const requestBody =
      init?.body ??
      (typeof Request !== "undefined" && input instanceof Request
        ? await input.clone().text()
        : null);
    const estimatedTokens = estimateProviderRequestTokens(requestBody);
    await this.acquire(estimatedTokens);
    return this.baseFetch(input, init);
  };

  private async acquire(estimatedTokens: number): Promise<void> {
    if (this.tpm > 0 && estimatedTokens > this.tpm) {
      throw new EvalRequestLimitError(
        `Estimated provider request size (${estimatedTokens} tokens) exceeds EVAL_TPM (${this.tpm})`,
      );
    }

    let release!: () => void;
    const previous = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    try {
      while (true) {
        const now = this.now();
        const cutoff = now - this.windowMs;
        while (this.events.length > 0 && this.events[0]!.at <= cutoff) {
          this.events.shift();
        }

        const requestWait =
          this.rpm > 0 && this.events.length >= this.rpm
            ? this.events[0]!.at + this.windowMs - now
            : 0;

        let tokenWait = 0;
        if (this.tpm > 0) {
          let remaining = this.events.reduce((sum, event) => sum + event.tokens, 0);
          if (remaining + estimatedTokens > this.tpm) {
            for (const event of this.events) {
              remaining -= event.tokens;
              tokenWait = Math.max(0, event.at + this.windowMs - now);
              if (remaining + estimatedTokens <= this.tpm) break;
            }
          }
        }

        const waitMs = Math.max(requestWait, tokenWait);
        if (waitMs <= 0) {
          this.events.push({ at: now, tokens: estimatedTokens });
          return;
        }
        await this.sleep(waitMs + 1);
      }
    } finally {
      release();
    }
  }
}
