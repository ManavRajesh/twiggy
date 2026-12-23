import { NextResponse, type NextRequest } from "next/server";

const SESSION_COOKIE_NAME = "twiggy_session";
const PROTECTED_PATHS = new Set(["/chat", "/profile"]);
const AUTH_PATHS = new Set(["/login", "/signup"]);

export function proxy(request: NextRequest): NextResponse | undefined {
  const { pathname } = request.nextUrl;
  const hasSessionCookie = request.cookies.has(SESSION_COOKIE_NAME);

  if (PROTECTED_PATHS.has(pathname) && !hasSessionCookie) {
    return NextResponse.redirect(new URL("/login", request.url));
  }
  if (AUTH_PATHS.has(pathname) && hasSessionCookie) {
    return NextResponse.redirect(new URL("/chat", request.url));
  }
}

export const config = {
  matcher: ["/chat", "/profile", "/login", "/signup"],
};
