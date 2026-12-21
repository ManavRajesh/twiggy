import { randomUUID } from "node:crypto";
import { z } from "zod";
import { schema, type TwiggyDb } from "../../db";
import { createApiToken } from "../auth/service";
import { generateOpaqueToken, hashPassword } from "../auth/tokens";
import { dietSchema, type Allergen } from "../data/schemas";
import { normalizeAllergens } from "../domain/allergens";
import { SUPPORTED_CITIES, resolveCityCentre } from "../domain/cities";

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
