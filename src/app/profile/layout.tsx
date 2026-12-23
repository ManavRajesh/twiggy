import type { ReactNode } from "react";
import { requirePageSession } from "../_lib/server-session";

export default async function ProfileLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  await requirePageSession();
  return children;
}
