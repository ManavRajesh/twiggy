import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  getUserFromBearerOrSession,
  SESSION_COOKIE_NAME,
} from "@/core/auth/service";
import { getDb } from "@/db";

export async function requirePageSession(): Promise<void> {
  const cookieStore = await cookies();
  if (!cookieStore.has(SESSION_COOKIE_NAME)) redirect("/login");

  const user = await getUserFromBearerOrSession(
    new Request("http://twiggy.local", {
      headers: { cookie: cookieStore.toString() },
    }),
    getDb(),
  );
  if (!user || user.authType !== "session") redirect("/login");
}
