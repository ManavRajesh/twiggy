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
npm run db:migrate
npm run db:seed
npm run dev
npm run check                 # lint, typecheck, and tests
npm run build
```

Apply committed migrations to the production database before every deployment
(or as a deployment release step):

```bash
DATABASE_URL="$PRODUCTION_DATABASE_URL" npm run db:migrate
```

After deployment, `/api/health` reports `schema.migrationsApplied` and
`schema.upToDate`; deploy only when `upToDate` is `true`. Do not use
`drizzle-kit push` for production schema changes.
For a database created by the former `db:push` workflow, `db:migrate` records a
baseline only after the existing tables, columns, types, and nullability match
a known migration snapshot; unknown layouts stop before application schema is
changed.

To smoke-test MCP against a local production server, run `npm run build`, start `npm run start -- --port 3000`, then run:

```bash
BASE_URL=http://127.0.0.1:3000 npm run mcp:smoke
```

Run a short eval with `npm run eval -- --limit 3`. The default run covers all 40 intents. For a single-provider Gemini run, use `npm run eval -- --provider google --model gemini-3.8-flash --no-fallback`; set `GEMINI_API_KEY` in `.env` first. When configuring a Groq fallback on quota/5xx errors, set `LLM_FALLBACK_PROVIDER=groq` and `LLM_FALLBACK_MODEL=openai/gpt-oss-120b` (default Groq model in `provider.ts`; `llama-3.3-70b-versatile` returns `model_not_found` on this key). A chat session can be started with, for example:

```bash
npm run chat -- --diet veg --allergens peanut --city Bengaluru --budget 400
```

## Eval results

Numbers below are copied from [`evals/results.md`](evals/results.md).

| Provider | Success (non-infra) | Success (all 40) | Infra errors | Constraint-violating intents | Avg. tool calls | Avg. input tokens | Latency p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `deterministic/busy-fallback`, `deterministic/tool-summary` | 21/40 (52.5%) | 21/40 (52.5%) | 0 | 1 (confirmation) | 0.15 | 197 | 492 / 677,857 ms |

Some eval intents are satisfied by deterministic code-level behaviours rather than the LLM—such as `deterministic/vague-request-clarification` (first-turn vague requests with an empty cart), `deterministic/named-restaurant-clarification`, `deterministic/quantity-clarification`, and `fast-path/deterministic` (plain affirmative confirming a prior preview). The **Provider** column records which path answered each turn.

The latest saved run did **not** complete with a live LLM: the results identify only deterministic fallback providers and report zero input tokens for most intents. Do not treat its success or latency scores as Gemini performance. The exact per-intent details are in `evals/results.md`; a production-model run is still pending quota confirmation.

### Eval failure case study: zero-result empty replies

Intents #10, #31, and #38 ask for Chinese food while declaring a soy allergy. In the failing run, search returned no safe matches, but the model ended its tool loop without user-facing text. The tool result did not make the reasons for zero results clear enough, and nothing guaranteed a final text response after the tool loop.

The fix stays at the Genie/tool-summary boundary: zero-result summaries now explain cuisine, allergen, diet, price, ETA, and spice exclusions; the prompt requires a diagnostic explanation and safe alternative; and an empty stream gets one forced no-tools text attempt followed by a deterministic reply. If no provider can answer before tools return data, Genie streams a clear busy message instead of an empty reply. No commerce guardrail or MCP input/output schema changed.

| Prior saved eval before the fix | 1 tool, 6,769 input / 61 output tokens, fail | 2 tools, 10,529 input / 129 output tokens, fail | 0 tools, 0 / 0 tokens, infra error |

After the fix, a scripted replay of all three exact profiles/cases returned diagnostic text in **3/3** cases (zero empty replies). These are local regression results, not production-model per-intent metrics; the Gemini eval remains pending quota confirmation.

## Known limitations and next steps

- Rate limits are in-memory and process-local; they are not shared across serverless instances.
- Gemini free-tier request quotas and Groq's 8,000-token/minute limit can cause 429s or unavailable responses. Fallback calls are capped at 768 output tokens and skipped when the conservative estimated input exceeds 6,000 tokens. Configure billing/quotas and monitor provider limits for production use.
- Local `o200k_harmony` sizing for a typical first order turn fell from 3,188 tokens (system 847, tools 2,319, history 22) to 1,354 (system 390, tools 942, history 22; the 30-token profile is included in system). This serialized-request estimate is not live provider usage; the fallback's 768-token output cap keeps the estimated request well below Groq's TPM ceiling.
- Order simulation is lazy: status is computed from elapsed time when requested, not by a background worker. `ORDER_SPEED` divides the default 10s/30s/90s/180s stage boundaries; use a larger value for faster demos.
- Catalog data contains duplicate dish names and dishes with spice level `0`, despite the documented 1–5 range. Intent 6 names a restaurant that is absent from the catalog.

Next, deploy the current source and confirm its SHA through `/api/health`, run the full eval on one production provider after quota is available, then address the measured budget/refusal failures and move rate limits to shared storage.
