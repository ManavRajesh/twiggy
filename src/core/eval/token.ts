import { randomUUID } from "node:crypto";
import { and, count, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type TwiggyDb } from "../../db";
import { createApiToken } from "../auth/service";
import { generateOpaqueToken, hashPassword } from "../auth/tokens";
import { dietSchema, type Allergen } from "../data/schemas";
import { normalizeAllergens } from "../domain/allergens";
import { SUPPORTED_CITIES, resolveCityCentre } from "../domain/cities";
import { AppError } from "../domain/errors";

const EVAL_TOKEN_WINDOW_MS = 60 * 60 * 1000;
const EVAL_TOKEN_REQUESTS_PER_WINDOW = 60;
const EVAL_TOKEN_MAX_CLIENTS = 10_000;
const EVAL_USER_DAILY_CAP = 1_000;
const evalTokenRequests = new Map<
  string,
  { windowStart: number; count: number }
>();

export function checkEvalTokenRateLimit(
  clientIp: string,
  now: number = Date.now(),
): boolean {
  for (const [key, bucket] of evalTokenRequests) {
    if (now - bucket.windowStart >= EVAL_TOKEN_WINDOW_MS) {
      evalTokenRequests.delete(key);
    }
  }

  const bucket = evalTokenRequests.get(clientIp);
  if (bucket) {
    if (bucket.count >= EVAL_TOKEN_REQUESTS_PER_WINDOW) return false;
    bucket.count += 1;
    return true;
  }
  if (evalTokenRequests.size >= EVAL_TOKEN_MAX_CLIENTS) return false;
  evalTokenRequests.set(clientIp, { windowStart: now, count: 1 });
  return true;
}

export function resetEvalTokenRateLimits(): void {
  evalTokenRequests.clear();
}

export async function assertEvalUserCapacity(
  db: TwiggyDb,
  now: Date = new Date(),
): Promise<void> {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const [row] = await db
    .select({ count: count() })
    .from(schema.users)
    .where(
      and(
        sql`left(${schema.users.id}, 7) = 'U_eval_'`,
        gt(schema.users.createdAt, since),
      ),
    );

  if (Number(row?.count ?? 0) >= EVAL_USER_DAILY_CAP) {
    throw new AppError(
      429,
      "EVAL_TOKEN_CAPACITY",
      "Eval token capacity is temporarily exhausted. Try again later.",
    );
  }
}

export const evalTokenRequestSchema = z
  .object({
    diet: dietSchema,
    allergens: z
      .array(z.string())
      .default([])
      .superRefine((values, ctx) => {
        const { unknown } = normalizeAllergens(values);
        if (unknown.length > 0) {
          ctx.addIssue({
            code: "custom",
            message: `Unknown allergen(s): ${unknown.join(", ")}`,
          });
        }
      })
      .transform((values): Allergen[] => normalizeAllergens(values).normalized),
    city: z
      .string()
      .trim()
      .min(1)
      .superRefine((value, ctx) => {
        if (!resolveCityCentre(value)) {
          ctx.addIssue({
            code: "custom",
            message: `Unsupported city "${value}". Expected one of: ${SUPPORTED_CITIES.join(", ")}`,
          });
        }
      })
      .transform((value) => resolveCityCentre(value)!),
    budget: z.number().int().positive().nullable().optional(),
  })
  .strict();

export type EvalTokenRequest = z.infer<typeof evalTokenRequestSchema>;

export async function createEvalUserWithToken(
  db: TwiggyDb,
  input: EvalTokenRequest,
): Promise<{ userId: string; token: string }> {
  const userId = `U_eval_${randomUUID()}`;
  const email = `eval-${randomUUID()}@twiggy.local`;
  const passwordHash = await hashPassword(generateOpaqueToken());

  await db.transaction(async (tx) => {
    await tx.insert(schema.users).values({
      id: userId,
      email,
      passwordHash,
      name: `Eval User (${input.city.city})`,
    });

    await tx.insert(schema.profiles).values({
      userId,
      address: input.city.address,
      lat: input.city.lat,
      lng: input.city.lng,
      city: input.city.city,
      diet: input.diet,
      allergens: input.allergens,
      defaultBudget: input.budget ?? null,
    });
  });

  const token = await createApiToken(db, userId);
  return { userId, token };
}
