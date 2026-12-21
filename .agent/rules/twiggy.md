---
trigger: always_on
description: Standing architecture, stack, security, and workflow rules for Twiggy food delivery.
---

# Twiggy Project Rules

## Project Overview

**Twiggy** is a food delivery application containing three pieces in **ONE Next.js (App Router, TypeScript) repository**:

1. **Commerce API** (REST API routes).
2. **MCP server at `/mcp`** (Streamable HTTP, per-user bearer-token auth, using the official `@modelcontextprotocol/sdk`).
3. **"Genie" web chat agent** that calls the **exact same** tool functions as the MCP server.

## Stack

- **Framework & Language:** Next.js (App Router) + TypeScript
- **Database & ORM:** Postgres on Neon + Drizzle ORM
- **Validation:** Zod for all schemas
- **AI / Agent:** Vercel AI SDK with a free tool-calling LLM (Gemini or Groq)
- **Testing:** Vitest
- **Deployment:** Vercel

## Non-Negotiables

- All business logic lives in `/src/core` (pure functions + DB access). The REST API, MCP tools, and Genie all call `/src/core`. No business logic is duplicated in prompts.
- Guardrails (allergens, diet, budget, confirmation id, closed restaurants, prompt-injection handling) are enforced in `/src/core` in code. The LLM prompt is never the only protection.
- Every cart and order row has `user_id`; every query is scoped by `user_id`.
- Money is stored in integer paise-free rupees (`INTEGER`); no floats.
- Never log secrets. Use `.env.example`; never commit `.env`.
- Write a Vitest test for every guardrail you add.
- Keep `ARCHITECTURE.md` and `README.md` updated as you build.
- After each task, run lint, typecheck, and tests, and summarise what changed in 5 lines.
