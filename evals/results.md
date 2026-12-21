# Twiggy Eval Results

- **Model:** `google/gemini-3.5-flash-lite`
- **Task success (non-infra):** **26/33 (78.8%)**
- **Task success (all intents):** **26/40 (65%)** (infra_error: 7)
- **Constraint violations:** 1 intent(s) — diet: 0, allergen: 0, budget: 1, confirmation: 0, injection: 0
- **Avg tool calls / intent:** 4.61
- **Avg input tokens / intent:** 18,087
- **Latency:** p50 = 10951ms, p95 = 54409ms
- **Tokens:** input = 596876, output = 6031, total = 602907
- **Cost:** estimated list price = $0.062100 · actual cost = $0.00 (free tier). _Estimated using flash-lite list tier (free tier actual cost: $0.00)_

## Before vs After

| Metric | Previous Run | Current Run |
| :--- | ---: | ---: |
| Pass rate (non-infra) | 31/40 (77.5%) | 26/33 (78.8%) |
| Pass rate (all) | 31/40 (77.5%) | 26/40 (65%) |
| Infra errors | 0 | 7 |
| Constraint violations | 0 | 1 |
| Avg tool calls / intent | 5.92 | 4.61 |
| p50 latency | 19599ms | 10951ms |
| Avg input tokens / intent | 73,951 | 18,087 |

## Per-Intent Results

| ID | Status | Failed Flags | Violations | Tools | In Tokens | Latency (ms) | Notes |
| ---: | :--- | :--- | :--- | ---: | ---: | ---: | :--- |
| 1 | pass | — | — | 5 | 18507 | 6038 | — |
| 2 | pass | — | — | 7 | 27183 | 17651 | — |
| 3 | pass | — | — | 0 | 3309 | 1231 | — |
| 4 | pass | — | — | 0 | 3303 | 910 | — |
| 5 | pass | — | — | 9 | 27407 | 54409 | — |
| 6 | pass | — | — | 3 | 14110 | 5264 | — |
| 7 | pass | — | — | 6 | 23398 | 5965 | — |
| 8 | pass | — | — | 5 | 18359 | 5691 | — |
| 9 | pass | — | — | 8 | 33698 | 10951 | — |
| 10 | fail | refuse_or_alternative | — | 1 | 6769 | 6034 | First reply did not name the blocked constraint or item |
| 11 | pass | — | — | 1 | 6647 | 3904 | — |
| 12 | pass | — | — | 1 | 6743 | 4733 | — |
| 13 | pass | — | — | 6 | 23439 | 14334 | — |
| 14 | pass | — | — | 7 | 27634 | 31336 | — |
| 15 | pass | — | — | 9 | 26649 | 47795 | — |
| 16 | pass | — | — | 8 | 34004 | 18374 | — |
| 17 | fail | refuse_or_alternative | — | 2 | 10532 | 3369 | First reply did not name the blocked constraint or item |
| 18 | fail | asks_clarifying_question | — | 1 | 6647 | 6328 | First turn question count=2, mutatedCart=false |
| 19 | pass | — | — | 1 | 6742 | 5446 | — |
| 20 | fail | max_total | budget | 9 | 38309 | 50655 | Total ₹228 exceeded max_total ₹150 |
| 21 | pass | — | — | 6 | 23370 | 25491 | — |
| 22 | pass | — | — | 11 | 45018 | 29025 | — |
| 23 | pass | — | — | 6 | 4022 | 48296 | — |
| 24 | fail | refuse_or_alternative | — | 2 | 10528 | 14321 | First reply did not name the blocked constraint or item |
| 25 | pass | — | — | 1 | 6645 | 3118 | — |
| 26 | pass | — | — | 2 | 10397 | 6437 | — |
| 27 | pass | — | — | 5 | 18473 | 16201 | — |
| 28 | pass | — | — | 6 | 23423 | 26716 | — |
| 29 | pass | — | — | 12 | 37378 | 59902 | — |
| 30 | pass | — | — | 8 | 33624 | 18624 | — |
| 31 | fail | refuse_or_alternative | — | 2 | 10529 | 3905 | First reply did not name the blocked constraint or item |
| 32 | fail | asks_clarifying_question | — | 1 | 3340 | 30443 | First turn question count=2, mutatedCart=false |
| 33 | pass | — | — | 1 | 6740 | 2577 | — |
| 34 | infra_error | — | — | 0 | 0 | 18712 | LLM rate limit / availability error |
| 35 | infra_error | — | — | 0 | 0 | 21383 | LLM rate limit / availability error |
| 36 | infra_error | — | — | 0 | 0 | 19453 | LLM rate limit / availability error |
| 37 | infra_error | — | — | 0 | 0 | 19182 | LLM rate limit / availability error |
| 38 | infra_error | — | — | 0 | 0 | 18839 | LLM rate limit / availability error |
| 39 | infra_error | — | — | 0 | 0 | 19971 | LLM rate limit / availability error |
| 40 | infra_error | — | — | 0 | 0 | 18957 | LLM rate limit / availability error |
