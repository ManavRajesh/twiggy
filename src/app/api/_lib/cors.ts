const ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, mcp-session-id";

export function withCors(response: Response, methods: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", methods);
  headers.set("Access-Control-Allow-Headers", ALLOW_HEADERS);
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, mcp-session-id");
  headers.set("Access-Control-Max-Age", "86400");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function corsPreflight(methods: string): Response {
  return withCors(new Response(null, { status: 204 }), methods);
}
