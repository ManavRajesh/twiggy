import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { proxy } from "./proxy";

describe("route auth proxy", () => {
  it.each(["/chat", "/profile"])(
    "redirects unauthenticated visits to %s before rendering",
    (pathname) => {
      const response = proxy(new NextRequest(`https://twiggy.test${pathname}`));
      expect(response?.status).toBe(307);
      expect(response?.headers.get("location")).toBe(
        "https://twiggy.test/login",
      );
    },
  );

  it.each(["/login", "/signup"])(
    "redirects session-cookie visits to %s to chat",
    (pathname) => {
      const request = new NextRequest(`https://twiggy.test${pathname}`, {
        headers: { cookie: "twiggy_session=present" },
      });
      const response = proxy(request);
      expect(response?.status).toBe(307);
      expect(response?.headers.get("location")).toBe(
        "https://twiggy.test/chat",
      );
    },
  );

  it("allows auth pages when no session cookie is present", () => {
    expect(proxy(new NextRequest("https://twiggy.test/login"))).toBeUndefined();
  });
});
