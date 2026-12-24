# Deployment

Schema changes are versioned in `drizzle/`. Apply the committed migrations to
the production database **before deploying application code**, or as a
deployment release step that completes before the new application receives
traffic:

```bash
DATABASE_URL="$PRODUCTION_DATABASE_URL" npm run db:migrate
```

Do not use `drizzle-kit push` against production; deploy schema changes only
through reviewed, committed migrations. The migration command uses
the committed journal and the supplied `DATABASE_URL`. If the database was
created by the former push workflow without a migration ledger, the command
records a baseline only when its application tables, columns, types, and
nullability exactly match a known migration snapshot; otherwise it stops
without changing the application schema.

After deploying, verify the live database is at the code's migration level:

```bash
curl -fsS https://twiggy-kappa.vercel.app/api/health \
  | jq '{status, db, schema}'
```

Proceed only when `schema.upToDate` is `true`. The response includes the number
of applied migrations and does not expose database credentials.

## Environment variables

Set `LLM_PROVIDER`, `LLM_MODEL`, and the matching provider key
(`GEMINI_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY`, plus `GROQ_API_KEY` if
using Groq). To configure a fallback provider for quota/5xx errors, set both
`LLM_FALLBACK_PROVIDER` (for example `groq`) and `LLM_FALLBACK_MODEL`
explicitly (default Groq fallback model: `openai/gpt-oss-120b`; do not use
`llama-3.3-70b-versatile`, which returned `model_not_found` on this key).
