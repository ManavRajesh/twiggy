import { eq } from "drizzle-orm";
import { z } from "zod";
import { schema, type TwiggyDb } from "../../db";
import { allergenSchema, dietSchema, type Allergen, type Diet } from "../data/schemas";
import { AppError } from "../domain/errors";

export const profileUpdateSchema = z
  .object({
    address: z.string().trim().min(1).max(500).optional(),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    city: z.string().trim().min(1).max(100).optional(),
    diet: dietSchema.optional(),
    allergens: z.array(allergenSchema).optional(),
    default_budget: z.number().int().positive().nullable().optional(),
  })
  .strict();

export type ProfileUpdateInput = z.infer<typeof profileUpdateSchema>;

export interface UserProfile {
  user_id: string;
  address: string;
  lat: number;
  lng: number;
  city: string;
  diet: Diet;
  allergens: Allergen[];
  default_budget: number | null;
}

function toUserProfile(row: typeof schema.profiles.$inferSelect): UserProfile {
  return {
    user_id: row.userId,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    city: row.city,
    diet: row.diet,
    allergens: row.allergens as Allergen[],
    default_budget: row.defaultBudget,
  };
}

export async function getProfile(
  db: TwiggyDb,
  userId: string,
): Promise<UserProfile> {
  const [row] = await db
    .select()
    .from(schema.profiles)
    .where(eq(schema.profiles.userId, userId))
    .limit(1);

  if (!row) {
    throw new AppError(404, "PROFILE_NOT_FOUND", "Profile not found");
  }

  return toUserProfile(row);
}

export async function updateProfile(
  db: TwiggyDb,
  userId: string,
  input: ProfileUpdateInput,
): Promise<UserProfile> {
  const updates: Partial<typeof schema.profiles.$inferInsert> = {};

  if (input.address !== undefined) updates.address = input.address;
  if (input.lat !== undefined) updates.lat = input.lat;
  if (input.lng !== undefined) updates.lng = input.lng;
  if (input.city !== undefined) updates.city = input.city;
  if (input.diet !== undefined) updates.diet = input.diet;
  if (input.allergens !== undefined) {
    updates.allergens = [...new Set(input.allergens)];
  }
  if (input.default_budget !== undefined) {
    updates.defaultBudget = input.default_budget;
  }

  if (Object.keys(updates).length === 0) {
    return getProfile(db, userId);
  }

  const [updated] = await db
    .update(schema.profiles)
    .set(updates)
    .where(eq(schema.profiles.userId, userId))
    .returning();

  if (!updated) {
    throw new AppError(404, "PROFILE_NOT_FOUND", "Profile not found");
  }

  return toUserProfile(updated);
}
