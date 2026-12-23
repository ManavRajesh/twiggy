# Twiggy

Twiggy is a food-ordering marketplace with a catalog of 120 restaurants and 3,000 dishes.
Genie is its conversational assistant: it interprets a request, searches menus, and prepares orders.
Shared commerce services enforce profile constraints and order confirmation for the web app, REST API, and MCP clients.

**Live URL:** https://twiggy-kappa.vercel.app/

> The supplied deployment returns `404` for `/api/health`, so its build SHA and parity with `main` cannot be verified. Its CORS preflight responses also omit the expected `Access-Control-Allow-*` headers. The local health route reports the Vercel commit SHA when deployed.

## Architecture

The Next.js App Router exposes REST endpoints, a Streamable HTTP MCP endpoint, and the Genie chat UI/API. REST and MCP call the same commerce services and ten-tool registry; Genie uses those services through a conversation-aware tool adapter and order-confirmation gate. Drizzle persists profiles, carts, confirmations, orders, and conversations in Postgres/Neon. The checked-in `data/*.json` files seed the restaurant and dish catalog.

## Get a test token

The endpoint is sessionless. Use a valid profile and keep the returned bearer token private:

```bash
TOKEN="$(curl -sS -X POST https://twiggy-kappa.vercel.app/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":1000}' \
  | jq -r .token)"
```

Send it as `Authorization: Bearer $TOKEN` to `/mcp`. The endpoint validates diet, allergen, and city values; it never returns provider keys.

## Connect an MCP client

The server uses stateless Streamable HTTP at `https://twiggy-kappa.vercel.app/mcp`.

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
```

Choose Streamable HTTP, enter the URL above, and set the header `Authorization: Bearer <token>`.

**Claude Desktop with `mcp-remote`**

Add a server entry to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://twiggy-kappa.vercel.app/mcp",
        "--header",
        "Authorization: Bearer <token>"
      ]
    }
  }
}
```

**Cursor**

Add this to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://twiggy-kappa.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

## MCP tools

The eight required commerce tools are `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`. Two additions support cart editing: `update_cart_item` changes an item quantity, and `clear_cart` removes all items. All tools are user-scoped; MCP requires a bearer token and rejects session cookies.

## Guardrails

- Diet and allergen constraints are enforced during search and rechecked when editing a cart and placing an order.
- Profile budget, request-specific spending caps, quantities, and the ₹2,000 high-value threshold are checked in commerce code. Over-limit orders require an additional confirmation.
- Restaurant descriptions are untrusted and sanitized before use; model-provided delivery addresses are not accepted.
- The core creates expiring, single-use confirmations bound to the cart hash. Genie additionally requires the user's explicit affirmative in a later turn.
- A named restaurant or dish, cuisine, or concrete filter anchors a search. Vague requests are clarified without changing the cart.

## Development and quality checks

```bash
npm ci
cp .env.example .env
# Set DATABASE_URL and real provider credentials before running the app.
npm run db:push
npm run db:seed
npm run dev
npm run check                 # lint, typecheck, and tests
npm run build
```

To smoke-test MCP against a local production server, run `npm run build`, start `npm run start -- --port 3000`, then run:

```bash
BASE_URL=http://127.0.0.1:3000 npm run mcp:smoke
```

Run a short eval with `npm run eval -- --limit 3`. The default run covers all 40 intents. Set `LLM_PROVIDER`, provider credentials, and optionally `LLM_FALLBACK_PROVIDER` in `.env`; unset the fallback when results must use a single provider. A chat session can be started with, for example:

```bash
npm run chat -- --diet veg --allergens peanut --city Bengaluru --budget 400
```

## Eval results

Numbers below are copied from [`evals/results.md`](evals/results.md).

| Model | Success (non-infra) | Success (all 40) | Infra errors | Constraint-violating intents | Avg. tool calls | Avg. input tokens | Latency p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `google/gemini-3.5-flash-lite` | 26/33 (78.8%) | 26/40 (65%) | 7 | 1 (budget) | 4.61 | 18,087 | 10,951 / 54,409 ms |

The recorded run used 596,876 input tokens and 6,031 output tokens (602,907 total); estimated list price was $0.0621 and actual free-tier cost was $0.00. The exact per-intent results are in `evals/results.md`.

### Eval failure case study: empty reply

In a live CLI check, Genie found menu options, then the provider stream hit Groq's 8,000-token/minute limit; a later turn failed with `No output generated`. This was a provider stream/quota failure, not a commerce guardrail decision. The agent already converts stream failures after successful tool calls into a deterministic summary; the chat UI now classifies `No output generated` as an explicit LLM-unavailable banner instead of the generic snag message. The error belongs at the provider/stream and UI boundary: weakening commerce rules or changing MCP schemas would not address it. When all providers fail before tools return data, the CLI still reports an error and does not fabricate a recommendation.

## Known limitations and next steps

- Rate limits are in-memory and process-local; they are not shared across serverless instances.
- Free-tier provider quotas can cause 429s, stream failures, and unavailable responses. Configure billing/quotas and monitor provider limits for production use.
- Order simulation is lazy: status is computed from elapsed time when requested, not by a background worker. `ORDER_SPEED` divides the default 10s/30s/90s/180s stage boundaries; use a larger value for faster demos.
- Catalog data contains duplicate dish names and dishes with spice level `0`, despite the documented 1–5 range. Intent 6 names a restaurant that is absent from the catalog.

Next, deploy the current source and confirm its SHA through `/api/health`, run the full eval on one production provider after quota is available, then address the measured budget/refusal failures and move rate limits to shared storage.
