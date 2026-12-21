# Twiggy Architecture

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
  - `agent/`: Genie backend (`genie.ts`, `gate.ts`, `affirmative.ts`, `prompt.ts` v1.0.4, `provider.ts` with Gemini/Groq + 429/5xx retry/backoff + immediate daily-quota failover via `LLM_FALLBACK_PROVIDER`/`LLM_FALLBACK_MODEL`, `conversations.ts`, `rate-limit.ts`). Tools come directly from `TWIGGY_TOOLS` with `userId` closed over; model context receives compact text summaries instead of full JSON (`GENIE_MAX_STEPS=6`). Empty replies trigger one `toolChoice="none"` recovery call, then a deterministic fallback. `place_order` is wrapped by a code-enforced gate requiring (a) matching `pending_confirmation_id`, (b) preview in an earlier turn, (c) strict affirmative message, and (d) prior extra-confirmation question + fresh affirmative + `acknowledge_extra=true` when `pending_requires_extra`. Cart edits (`add_to_cart`, `update_cart_item`, `clear_cart`) clear `pending_confirmation_id` and `pending_extra_prompted`. Includes a deterministic fast path for plain affirmatives.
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
