import { randomUUID } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { schema, type TwiggyDb } from "../../db";
import { allergenSchema, dietSchema } from "../data/schemas";
import { resolveCityCentre } from "../domain/cities";
import { AppError } from "../domain/errors";
import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from "./tokens";

export const SESSION_COOKIE_NAME = "twiggy_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  authType: "bearer" | "session";
}

export const signupSchema = z
  .object({
    email: z.string().trim().email().max(254),
    password: z.string().min(8).max(128),
    name: z.string().trim().min(1).max(100),
    city: z.string().trim().min(1).default("Bengaluru"),
    address: z.string().trim().min(1).max(500).optional(),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    diet: dietSchema.default("veg"),
    allergens: z.array(allergenSchema).default([]),
    default_budget: z.number().int().positive().nullable().optional(),
  })
  .strict();

export const loginSchema = z
  .object({
    email: z.string().trim().email().max(254),
    password: z.string().min(1).max(128),
  })
  .strict();

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const pgError = error as { code?: string; cause?: { code?: string } };
  return pgError.code === "23505" || pgError.cause?.code === "23505";
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) {
    return null;
  }
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return null;
  }
  const token = match[1]?.trim();
  return token && token.length > 0 ? token : null;
}

export function extractSessionToken(request: Request): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) {
    return null;
  }
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const name = part.slice(0, eqIdx).trim();
    if (name === SESSION_COOKIE_NAME) {
      const value = part.slice(eqIdx + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

export function buildSessionCookieHeader(
  rawToken: string,
  maxAgeSeconds: number = SESSION_TTL_SECONDS,
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (process.env.NODE_ENV === "production") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(): string {
  return buildSessionCookieHeader("", 0);
}

export async function createSession(
  db: TwiggyDb,
  userId: string,
): Promise<string> {
  const rawToken = generateOpaqueToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

  await db.insert(schema.sessions).values({
    tokenHash,
    userId,
    expiresAt,
  });

  return rawToken;
}

export async function createApiToken(
  db: TwiggyDb,
  userId: string,
): Promise<string> {
  const rawToken = generateOpaqueToken();
  const tokenHash = hashToken(rawToken);

  await db.insert(schema.apiTokens).values({
    tokenHash,
    userId,
  });

  return rawToken;
}

export async function signupUser(
  db: TwiggyDb,
  input: SignupInput,
): Promise<{ user: Omit<AuthenticatedUser, "authType">; sessionToken: string }> {
  const email = input.email.toLowerCase();
  const cityCentre = resolveCityCentre(input.city);
  const address = input.address ?? cityCentre?.address ?? input.city;
  const lat = input.lat ?? cityCentre?.lat ?? 12.9716;
  const lng = input.lng ?? cityCentre?.lng ?? 77.5946;
  const city = cityCentre?.city ?? input.city;
  const userId = `U_${randomUUID()}`;
  const passwordHash = await hashPassword(input.password);
  const uniqueAllergens = [...new Set(input.allergens)];

  try {
    await db.transaction(async (tx) => {
      await tx.insert(schema.users).values({
        id: userId,
        email,
        passwordHash,
        name: input.name,
      });

      await tx.insert(schema.profiles).values({
        userId,
        address,
        lat,
        lng,
        city,
        diet: input.diet,
        allergens: uniqueAllergens,
        defaultBudget: input.default_budget ?? null,
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(409, "EMAIL_EXISTS", "An account with this email already exists");
    }
    throw error;
  }

  const sessionToken = await createSession(db, userId);

  return {
    user: { id: userId, email, name: input.name },
    sessionToken,
  };
}

export async function loginUser(
  db: TwiggyDb,
  input: LoginInput,
): Promise<{ user: Omit<AuthenticatedUser, "authType">; sessionToken: string }> {
  const email = input.email.toLowerCase();
  const [userRow] = await db
    .select({
      id: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
      passwordHash: schema.users.passwordHash,
    })
    .from(schema.users)
    .where(eq(schema.users.email, email))
    .limit(1);

  if (!userRow) {
    throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  const valid = await verifyPassword(input.password, userRow.passwordHash);
  if (!valid) {
    throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  const sessionToken = await createSession(db, userRow.id);

  return {
    user: { id: userRow.id, email: userRow.email, name: userRow.name },
    sessionToken,
  };
}

export async function logoutSession(
  db: TwiggyDb,
  rawSessionToken: string | null,
): Promise<void> {
  if (!rawSessionToken) {
    return;
  }
  await db
    .delete(schema.sessions)
    .where(eq(schema.sessions.tokenHash, hashToken(rawSessionToken)));
}

export interface AuthLookupOptions {
  bearerOnly?: boolean;
}

export async function getUserFromBearerOrSession(
  request: Request,
  db: TwiggyDb,
  options: AuthLookupOptions = {},
): Promise<AuthenticatedUser | null> {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== null) {
    const bearer = extractBearerToken(request);
    if (!bearer) {
      return null;
    }
    const tokenHash = hashToken(bearer);
    const [row] = await db
      .select({
        id: schema.users.id,
        email: schema.users.email,
        name: schema.users.name,
      })
      .from(schema.apiTokens)
      .innerJoin(schema.users, eq(schema.apiTokens.userId, schema.users.id))
      .where(eq(schema.apiTokens.tokenHash, tokenHash))
      .limit(1);

    return row ? { ...row, authType: "bearer" } : null;
  }

  if (options.bearerOnly) {
    return null;
  }

  const sessionToken = extractSessionToken(request);
  if (!sessionToken) {
    return null;
  }

  const tokenHash = hashToken(sessionToken);
  const [row] = await db
    .select({
      id: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
    })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.sessions.userId, schema.users.id))
    .where(
      and(
        eq(schema.sessions.tokenHash, tokenHash),
        gt(schema.sessions.expiresAt, new Date()),
      ),
    )
    .limit(1);

  return row ? { ...row, authType: "session" } : null;
}

export async function requireUser(
  request: Request,
  db: TwiggyDb,
): Promise<AuthenticatedUser> {
  const user = await getUserFromBearerOrSession(request, db);
  if (!user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }
  return user;
}
