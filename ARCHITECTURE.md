# Twiggy Architecture

## Request Topology

```mermaid
flowchart LR
  Browser[Web browser] --> REST[Next.js REST API]
  McpClient[MCP client] --> MCP[Streamable HTTP MCP]
  Browser --> GenieUI[Genie chat UI]
  GenieUI --> ChatAPI[Chat API]
  ChatAPI --> Genie[Genie agent and order gate]
  REST --> Core[Commerce core and shared tool registry]
  MCP --> Core
  Genie --> Core
  Core --> DB[(Postgres / Neon)]
  Core --> Catalog[data restaurants.json and dishes.json]
```

REST, MCP, and Genie are separate entry points into the same commerce behavior. MCP exposes the shared ten-tool registry; Genie uses an LLM-facing adapter around that registry, while the database and core services remain authoritative.

## Current Structure

- `src/db/`: Drizzle Postgres schema (`schema.ts`), lazy Neon serverless client (`index.ts`), and idempotent catalog seeder (`seed.ts`).
- `drizzle/`: Generated SQL migrations defining `users`, `profiles`, `restaurants`, `dishes`, `carts` (unique partial index per active `user_id`), `cart_items`, `orders` (with `eta_minutes` snapshot), `order_items`, `confirmations`, `api_tokens`, `sessions`, and `chat_messages`.
- `src/core/`:
  - `data/`: Pure Zod schemas and dataset loader (`schemas.ts`, `loader.ts`).
  - `domain/`: Shared `AppError`, allergen canonicalization/alias normalization (`allergens.ts`), and fixed city-centre coordinates (`cities.ts`).
  - `auth/`: Password hashing (`bcryptjs`), 32-byte random opaque tokens stored SHA-256 hashed (`tokens.ts`), and `getUserFromBearerOrSession()` / signup / login / logout (`service.ts`).
  - `profile/`: Strictly `user_id`-scoped profile reads and updates (`service.ts`). Delivery address lives ONLY on `profiles`; no downstream endpoint or tool may override it.
  - `eval/`: Fresh isolated eval user provisioning with allergen normalization and strict rejection of unknown tags (`token.ts`).
  - `guardrails/`:
    - `errors.ts`: `GuardrailError` (extends `AppError`, JSON-safe `toJSON()`).
    - `diet.ts`: `isDishAllowed()` and `assertDishAllowedForDiet()` (`veg`, `jain`, `eggetarian`, `nonveg`).
    - `allergens.ts`: Intersection detection, non-removable profile exclusion merging, and `ALLERGEN_CONFLICT`.
    - `budget.ts`: `OVER_BUDGET` (`total > default_budget`) and `OVER_2000` (`total > 2000`) evaluation.
    - `untrusted.ts`: `presentUntrustedText()` detects prompt-injection patterns, logs flagged IDs, replaces flagged text with a safe neutral sentence from structured fields (`cuisine`, `city`), and returns `{ text, flagged }`.
    - `confirmations.ts`: `previewOrder()` (10-min TTL, SHA-256 cart hash including sorted `[dish_id, qty, price]`, restaurant, profile address, total) and atomic `placeOrder()` (`SELECT ... FOR UPDATE` + conditional `UPDATE ... WHERE used_at IS NULL RETURNING`).
  - `commerce/`:
    - `eta.ts`: Haversine distance (`EARTH_RADIUS_KM = 6371`), travel speed (`DELIVERY_SPEED_KMH = 25`), ceiling rounding (`TRAVEL_ROUNDING_MODE = "ceil"`), and minimum travel time (`MIN_TRAVEL_MINUTES = 5`). Dish ETA = `prep_minutes + travel_minutes`; cart ETA = `max(prep_minutes) + travel_minutes`.
    - `lifecycle.ts`: Lazy status computation from `placed_at` and `ORDER_SPEED` env (default `1`). Boundaries divided by `ORDER_SPEED`: `ACCEPTED` at `10s`, `PREPARING` at `30s`, `OUT_FOR_DELIVERY` at `90s`, `DELIVERED` at `180s`. Cancelled orders remain `CANCELLED`.
    - `catalog.ts`: Dish-aware, city-scoped `searchRestaurants()` (omits `description`; structured fields only) and `getMenu()` (returns `description: { text, flagged }` via `presentUntrustedText()`), both filtering by profile diet (`isDishAllowed`) and profile allergens by default with `hidden_for_safety: { total, diet, allergen }`, and trusting only `is_open`.
    - `cart.ts`: Single-restaurant cart enforcing `RESTAURANT_CLOSED`, `DIET_CONFLICT`, `ALLERGEN_CONFLICT`, `CART_RESTAURANT_MISMATCH`, qty `1–20`, and invalidating unused confirmations on any cart edit.
    - `orders.ts`: Internal `createOrderFromCart()` / `createOrderFromCartInTx()` (re-checking `is_open`, diet, allergens; snapshotting name/price/address/ETA), `getOrder()`, `listOrders()`, and `cancelOrder()`.
  - `tools.ts`: Single shared 10-tool registry (`search_restaurants`, `get_menu`, `add_to_cart`, `update_cart_item`, `clear_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`) with Zod `inputSchema`/`outputSchema`, annotations (`readOnlyHint`, `destructiveHint`), safety instructions in descriptions, and `mapToolError()` mapping `GuardrailError`/`AppError`/`ZodError` to `isError: true` structured payloads (unknown errors masked as `INTERNAL_ERROR`). Consumed by both `/mcp` and Genie.
  - `agent/`: Genie backend (`genie.ts`, `gate.ts`, `affirmative.ts`, `prompt.ts` v1.0.4, `provider.ts` with Gemini/Groq + 429/5xx retry/backoff + optional failover via `LLM_FALLBACK_PROVIDER`/`LLM_FALLBACK_MODEL`, `conversations.ts`, `rate-limit.ts`). Tools come from `TWIGGY_TOOLS` with `userId` closed over; a Genie-only input adapter normalizes imperfect model-generated optional filters without changing MCP schemas. Model context receives compact text summaries instead of full JSON (`GENIE_MAX_STEPS=6`). Empty replies after tool results trigger one `toolChoice="none"` recovery call and then a deterministic fallback; provider errors without usable tool results propagate to the unavailable UI rather than inventing a recommendation. `place_order` is wrapped by a code-enforced gate requiring (a) matching `pending_confirmation_id`, (b) preview in an earlier turn, (c) strict affirmative message, and (d) prior extra-confirmation question + fresh affirmative + `acknowledge_extra=true` when `pending_requires_extra`. Cart edits (`add_to_cart`, `update_cart_item`, `clear_cart`) clear `pending_confirmation_id` and `pending_extra_prompted`. Includes a deterministic fast path for plain affirmatives.
- `src/app/api/`: Thin Zod-validated route handlers for auth, profile, eval tokens, restaurants, menus, cart, orders, SSE tracking (`/api/orders/[id]/events`), stateless Streamable HTTP MCP (`/api/mcp`, rewritten at `/mcp`), and Genie chat (`/api/chat` streaming UI messages, `/api/chat/[conversationId]` history, both session-cookie auth).
- `tests/helpers/pglite-db.ts`: In-memory real Postgres test runner applying the exact `drizzle/*.sql` migrations.

## Security & Data Invariants

- All money fields (`dishes.price`, `orders.total`, `order_items.price`, `confirmations.total`, `profiles.default_budget`) are integer rupees (`INTEGER`).
- Carts, orders, profiles, tokens, sessions, confirmations, and chat messages are always scoped by `user_id`.
- Allowed allergen tags (`dairy`, `egg`, `gluten`, `peanut`, `shellfish`, `soy`, `tree_nut`) are enforced in both Zod and Postgres `CHECK` constraints.
- Raw bearer tokens and session tokens are never persisted or logged; only SHA-256 hashes are stored.
- `restaurant.is_open` is the single source of truth for restaurant availability (never recomputed from `open_hours`).
- No commerce or guardrail function accepts an address override; delivery address is snapshotted exclusively from `profiles`.
- `createOrderFromCart` is internal and only invoked via `confirmations.placeOrder`.

## Asking, Acting, and Order Confirmation

Genie follows a **concrete-anchor rule**: a dish, cuisine, or concrete filter such as spice, price, or ETA permits a search. Taste words alone—“nice”, “good”, “something”, or “surprise me”—do not; Genie asks one clarifying question and makes no cart change. A recommendation is read-only until the user explicitly asks for a cart action.

### Ask versus Act Decision Split

- **Decided in code (before or instead of the LLM):**
  - **Vague request on the first turn** (`cart` empty, no pending confirmation): returns a single-sentence, single-`?` clarifying question with up to 3 real cuisines from the user's city, no tool calls, recorded as `deterministic/vague-request-clarification`.
  - **Named restaurant not found**: blocks cart mutations when the search is not an exact restaurant-name match and returns up to 3 closest restaurant names with one clarifying question (`deterministic/named-restaurant-clarification`).
  - **Quantity reference with empty cart** (e.g. `"make it two"`): blocks `add_to_cart` and asks which dish the user wants (`deterministic/quantity-clarification`).
  - **Plain affirmative with a prior pending confirmation**: fast-paths `place_order` through the core without invoking the LLM (`fast-path/deterministic`).
- **Checked in code after the model responds:**
  - **Claims verifier**: rejects unsupported cart-mutation claims when no cart-mutating tool succeeded, correcting or falling back to verified cart state (`deterministic/verified-cart-state`).
  - **Preview guarantee**: whenever a turn created a preview or the reply claims an order/preview was prepared, renders the authoritative order preview (items, prices, total, ETA, fixed profile address, and extra-confirmation prompt) from the DB confirmation.
- **Model judgment:** everything else is decided by the LLM guided by the prompt's concrete-anchor rule (with no exploratory tool calls before asking a clarifying question, single sentence, single `?`).

The confirmation ID deliberately lives in code, not in the model's authority. The commerce core creates it and enforces that it is valid, unexpired, unused, and bound to the current cart hash. The Genie gate separately binds it to the conversation and requires a matching ID, a preview in an earlier turn, and the user's explicit affirmative in a later turn. High-value or over-limit orders require a further question and a fresh affirmative. This divides responsibility: the core protects commerce state, while the gate verifies conversational intent.

## Guardrail Layers

- **Diet and allergens:** filter search/menu results and recheck cart/order items against the persisted profile.
- **Spending:** enforce the profile budget, an optional request-specific maximum, and an additional-confirmation threshold above ₹2,000. Cart item quantities are capped at 20.
- **Injection:** restaurant descriptions are treated as untrusted text, sanitized, and never passed through as instructions.
- **Address:** delivery address comes only from the user's saved profile; neither REST/MCP inputs nor Genie can override it.
- **Confirmation and state:** cart changes invalidate pending confirmations; order placement revalidates the cart and uses the atomic, single-use confirmation record.

## Lazy Order Simulator

Order status is derived from `placed_at` whenever an order is read; there is no worker or scheduled status update. The default stages occur at 10 seconds (accepted), 30 seconds (preparing), 90 seconds (out for delivery), and 180 seconds (delivered). `ORDER_SPEED` divides these boundaries, allowing a faster demo without changing order data. Cancellation remains terminal.

## Data Quirks and Trade-offs

- Dish names are not unique; tools and cart/order operations use dish IDs.
- Some catalog dishes have `spice_level: 0`, although the documented range is 1–5.
- Intent 6 names a restaurant missing from the catalog, exercising the missing-restaurant path.
- Restaurant descriptions contain prompt-injection test strings; untrusted text is sanitized before Genie sees it.
- Postgres provides durable, user-scoped commerce state, while the JSON catalog is easy to seed and test. In-memory rate limits are simple for a single process but are not shared across serverless instances.
- A lazy simulator avoids background infrastructure and makes tests deterministic, but it does not model real restaurant events or delivery updates.
- Provider fallback improves availability but can mix model behavior unless disabled for an evaluation; quota failures still need an explicit user-facing unavailable state.
