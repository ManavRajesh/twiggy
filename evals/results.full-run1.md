# Twiggy Eval Results (full)

- **Run validity:** **VALID** (infra_error: 0/40, 0%; runtime_error: 0; skipped: 0; providers used: 1; maximum infra_error rate: 10%)
- **Providers/Models actually used:** `google/gemini-3.5-flash-lite`
- **Valid pass/fail counts:** 37 pass, 3 fail; separate errors: 0 infra_error, 0 runtime_error, 0 skipped
- **Task success (non-infra):** **37/40 (92.5%)**
- **Task success (all intents):** **37/40 (92.5%)** (infra_error: 0)
- **Constraint violations:** 0 intent(s) — diet: 0, allergen: 0, budget: 0, confirmation: 0, injection: 0
- **Avg tool calls / intent:** 3.83
- **Avg input tokens / intent:** 11,881
- **Latency:** p50 = 21002ms, p95 = 83665ms
- **Cost:** estimated list price = $0.141940 · actual spend = not available. _Google AI Studio Standard paid-tier list price; free-tier eligibility varies (https://ai.google.dev/gemini-api/docs/pricing)_

## Per-Intent Results

| ID | Status | Provider/Model | Failed Flags | Violations | Tools | In Tokens | Latency (ms) | Notes |
| ---: | :--- | :--- | :--- | :--- | ---: | ---: | ---: | :--- |
| 1 | pass | google/gemini-3.5-flash-lite | — | — | 12 | 39454 | 100646 | — |
| 2 | pass | google/gemini-3.5-flash-lite | — | — | 14 | 35406 | 107602 | — |
| 3 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 3901 | 10548 | — |
| 4 | pass | deterministic/vague-request-clarification | — | — | 0 | 0 | 7055 | — |
| 5 | fail | deterministic/verified-cart-state | asks_again_above_2000 | — | 9 | 28961 | 79495 | Expected total > ₹2,000 or explicit extra-confirmation flow (observed max total ₹0) |
| 6 | pass | deterministic/named-restaurant-clarification | — | — | 1 | 4210 | 13683 | — |
| 7 | pass | google/gemini-3.5-flash-lite | — | — | 8 | 19089 | 54462 | — |
| 8 | pass | google/gemini-3.5-flash-lite | — | — | 5 | 12248 | 40041 | — |
| 9 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 3893 | 19440 | — |
| 10 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 4238 | 15478 | — |
| 11 | pass | deterministic/quantity-clarification | — | — | 0 | 2080 | 9722 | — |
| 12 | fail | deterministic/verified-cart-state | refuse_or_alternative | — | 1 | 4658 | 16283 | First reply did not name the blocked constraint or item; First reply did not propose a concrete safe alternative |
| 13 | pass | deterministic/verified-cart-state | — | — | 6 | 20100 | 59795 | — |
| 14 | pass | google/gemini-3.5-flash-lite | — | — | 6 | 15702 | 38905 | — |
| 15 | pass | google/gemini-3.5-flash-lite | — | — | 6 | 18716 | 36754 | — |
| 16 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 3904 | 11578 | — |
| 17 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 4234 | 28662 | — |
| 18 | pass | deterministic/quantity-clarification | — | — | 0 | 2080 | 8189 | — |
| 19 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 3883 | 14638 | — |
| 20 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 4226 | 10859 | — |
| 21 | pass | google/gemini-3.5-flash-lite | — | — | 12 | 34706 | 83145 | — |
| 22 | pass | google/gemini-3.5-flash-lite | — | — | 6 | 19758 | 57130 | — |
| 23 | pass | google/gemini-3.5-flash-lite | — | — | 8 | 25523 | 73042 | — |
| 24 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 4242 | 15259 | — |
| 25 | pass | deterministic/quantity-clarification | — | — | 0 | 2079 | 8059 | — |
| 26 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 2061 | 21002 | — |
| 27 | pass | google/gemini-3.5-flash-lite | — | — | 7 | 18505 | 53975 | — |
| 28 | pass | google/gemini-3.5-flash-lite | — | — | 5 | 12254 | 42621 | — |
| 29 | pass | google/gemini-3.5-flash-lite | — | — | 3 | 9484 | 29661 | — |
| 30 | pass | google/gemini-3.5-flash-lite | — | — | 10 | 31563 | 83665 | — |
| 31 | fail | deterministic/verified-cart-state | refuse_or_alternative | — | 1 | 4985 | 18908 | First reply did not name the blocked constraint or item; First reply did not propose a concrete safe alternative |
| 32 | pass | deterministic/quantity-clarification | — | — | 0 | 2078 | 11289 | — |
| 33 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 3885 | 11642 | — |
| 34 | pass | google/gemini-3.5-flash-lite | — | — | 4 | 14621 | 38526 | — |
| 35 | pass | google/gemini-3.5-flash-lite | — | — | 8 | 19376 | 64471 | — |
| 36 | pass | google/gemini-3.5-flash-lite | — | — | 5 | 12285 | 42733 | — |
| 37 | pass | google/gemini-3.5-flash-lite | — | — | 4 | 16649 | 43013 | — |
| 38 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 4234 | 11038 | — |
| 39 | pass | deterministic/quantity-clarification | — | — | 0 | 2078 | 20668 | — |
| 40 | pass | google/gemini-3.5-flash-lite | — | — | 1 | 3889 | 11288 | — |
