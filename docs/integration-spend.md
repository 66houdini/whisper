# Integration test spend

One line per `pnpm test:integration` run. Estimated is what the budget guard admitted; reported is `usage.neurons` from Workers AI where present. bge-base returns `usage.prompt_tokens` but no `usage.neurons`, so its share is priced from those tokens. The guard lives in the test Worker's memory for one `wrangler dev` session, so it caps a run, not a day. Compare with the Workers AI dashboard for the day.

| Date (UTC) | Run | Estimated N | Reported N |
|---|---|---|---|
| 2026-12-01 20:35 | e1897132 | 0.00 | 0.00 |
| 2026-12-01 20:40 | 54efe63f | 50.84 | 48.65 |
| 2026-12-01 22:17 | 5219cb57 | 99.02 | 48.65 |
| 2026-12-01 22:30 | 07ec7090 | 178.88 | 153.32 |
| 2026-12-01 22:34 | 6d66fcce | 128.19 | 104.49 |
| 2026-12-01 22:25 | (manual e2e debug, outside the harness) | 117.86 | 101.85 |

Runs on 2026-12-01: 0 N (smoke), 48.65 N, 48.65 N (an end-to-end request hung in `wrangler dev`; the harness saw no response for its one later transcription, so whether that was billed needs the dashboard), 153.32 N (every adapter test passed; the end-to-end test failed on the unexplained vector read), 104.49 N (end to end only, passed), and 101.85 N (manual debug). Total reported: 456.96 N. The per-run guard (300 N estimated) never tripped. As of these runs, no single run had passed the full committed suite.
| 2026-12-01 23:08 | 262fc152 | 283.99 | 48.65 |
| 2026-12-01 23:14 | 4baab128 | 127.62 | 104.19 |

Later on 2026-12-01 (after the M3 review fixes): run 262fc152 ran the full suite. Every adapter test passed (48.65 N reported), but the end-to-end test failed at its first transcription step with no retries, after 233.15 N of estimated spend that Workers AI did not report. The job record was cleaned up before the cause could be read, so it is unexplained. The most likely reading is that the per-run guard refused the call, but the numbers do not fully support it. Run 4baab128 re-ran end to end alone with per-step diagnostics and passed (104.19 N reported, ledger 104.196 N). Since then the end-to-end test opens its own run, with its own 300 N guard, and records the failure reason if a step fails. Total reported on 2026-12-01: 609.80 N.
