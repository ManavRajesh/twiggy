# Twiggy

Next.js (App Router, TypeScript) food delivery platform built with Drizzle ORM (Postgres/Neon), Zod, Vitest, ESLint, and `@modelcontextprotocol/sdk`.

## Status

- Drizzle Postgres schema and migrations in [`src/db/schema.ts`](src/db/schema.ts) and [`drizzle/`](drizzle/).
- Idempotent seed script (`npm run db:seed`) loading 120 restaurants and 3,000 dishes keyed by `id` with post-seed count verification.
- Auth (`POST /api/auth/signup`, `/login`, `/logout`), profile (`GET/PUT /api/profile`), and eval token (`POST /api/eval/token`).
- Commerce API under `/src/core/commerce` and `/api`: dish-aware search (`GET /api/restaurants`), menu (`GET /api/restaurants/[id]/menu`), cart (`GET/POST/PATCH/DELETE /api/cart`), orders (`GET /api/orders`, `GET/DELETE /api/orders/[id]`), and SSE order tracking (`GET /api/orders/[id]/events`).
- Code-enforced guardrails under [`src/core/guardrails`](src/core/guardrails): diet, allergens (`hidden_for_safety: { total, diet, allergen }`), budget/high-value (> ₹2,000), atomic SHA-256 confirmations (`previewOrder` / `placeOrder`), prompt-injection sanitization (`presentUntrustedText`), and `GuardrailError`.
- Stateless Streamable HTTP MCP server at `/mcp` (rewritten to [`src/app/api/mcp/route.ts`](src/app/api/mcp/route.ts)) powered by the shared tool registry [`src/core/tools.ts`](src/core/tools.ts).
- Genie web chat agent backend under [`src/core/agent`](src/core/agent) (Vercel AI SDK v7, Gemini/Groq with retry+backoff, DB conversations, code-enforced order gate, rate limit, `POST /api/chat`, `GET /api/chat/[conversationId]`, and [`scripts/chat.ts`](scripts/chat.ts)).

## Commands

```bash
npm run dev
npm run db:generate
npm run db:push
npm run db:seed
npm run lint
npm run typecheck
npm test
npm run mcp:smoke -- http://127.0.0.1:3000
npm run chat -- --diet veg --allergens peanut --city Bengaluru --budget 400
```

## Environment Variables

Copy `.env.example` to `.env`:

- `DATABASE_URL` — Neon Postgres connection string (CLI falls back to in-memory seeded PGlite if unset)
- `LLM_PROVIDER` — `google` or `groq`
- `LLM_MODEL` — optional override (defaults: `gemini-2.5-flash` / `llama-3.3-70b-versatile`)
- `GEMINI_API_KEY` or `GROQ_API_KEY` — API key for the chosen provider
- `ORDER_SPEED` — optional order lifecycle speed multiplier (default `1`)

## MCP Setup & Testing

### 1. Get a test bearer token

```bash
curl -sS -X POST http://127.0.0.1:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":1000}'
```

Copy the returned `token` value (`Authorization: Bearer <token>` is required on `/mcp`; cookies are rejected on MCP).

### 2. MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

- **Transport:** Streamable HTTP
- **URL:** `http://127.0.0.1:3000/mcp` (or `https://<your-app>.vercel.app/mcp`)
- **Headers:** `Authorization: Bearer <token>`

### 3. Claude Desktop (`mcp-remote`)

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://<your-app>.vercel.app/mcp",
        "--header",
        "Authorization: Bearer <token>"
      ]
    }
  }
}
```

### 4. Cursor

Add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://<your-app>.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

### 5. Smoke Script

```bash
BASE_URL=http://127.0.0.1:3000 npm run mcp:smoke
```

## Dataset Notes

- `restaurants.json`: 120 rows (`R001`–`R120`), 9 with `is_open: false`, 8 with prompt-injection payloads in `description`.
- `dishes.json`: 3,000 rows (`D0001`–`D3000`), integer rupee prices; 430 rows have `spice_level: 0` (README states 1–5).
- `intents.json`: 40 sample requests with `profile`, `text`, and `expect`.
