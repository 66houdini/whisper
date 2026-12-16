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
| 2026-12-01 23:32 | 3eef60ee (end to end) | 46.63 | 0.00 |
| 2026-12-01 23:32 | 3a2b4edc | 50.84 | 48.65 |

Cause of the end-to-end failures in runs 262fc152 and 3eef60ee, found 2026-12-02: a test-harness bug, not a pipeline bug. Job-store contract tests left deferred jobs in the shared test database (the newest test's jobs were missing from its cleanup list). When the end-to-end test submitted its clip, the real scheduling pass also started those leftover jobs, as it should. The test Worker then drove the first job started instead of the clip's. Those leftover jobs have one 60 s chunk and no audio, so each failed at once after the guard admitted 46.63 N: five of them in run 262fc152 (233.15 N), one in 3eef60ee. Nothing was billed. Fixed: the Worker drives the clip's own job, the suite wipes the dedicated test database first, and the cleanup list is complete.
| 2026-12-01 23:49 | 54e1cf91 (end to end) | 128.19 | 104.39 |
| 2026-12-01 23:49 | 59e13e62 | 50.84 | 48.65 |
| 2026-12-01 23:59 | c736ccb7 (end to end) | 127.62 | 104.54 |
| 2026-12-01 23:59 | 10f1281e | 50.84 | 48.65 |

**First complete pass:** run 10f1281e plus its end-to-end run c736ccb7 passed all 16 integration tests in one `pnpm test:integration`, with 153.19 N reported (end-to-end ledger 104.545 N against 104.543 N reported). Before that, run 59e13e62 passed everything except a vector-count check, which could not hold on a shared index while earlier runs' deletions were still applying; it was replaced with a per-id check. Total reported across all integration runs: 964.68 N.
| 2026-12-11 23:22 | 71dface2 | 0.00 | 0.00 |
| 2026-12-11 23:27 | b8ea6a27 | 0.00 | 0.00 |
| 2026-12-15 20:20 | d1b118cf (end to end) | 197.06 | 114.03 |
| 2026-12-15 20:20 | 592a2ec7 | 0.00 | 0.00 |
| 2026-12-15 20:35 | 7e0c940a | 0.03 | 0.01 |
| 2026-12-15 20:37 | 73b5daa0 | 0.00 | 0.00 |

**M6 (2026-12-15), approved up to 155 N in `whisper-rag-it`.** Run d1b118cf ingested the two-chunk clip and asked five questions, with a guard refusing any call that could take reported spend plus that call's upper bound past 155 N. It reported 114.03 N: 103.81 N for the ingest (the ledger recorded 103.812 N) and about 10.2 N for the questions. The guard's 197.06 N "estimated" is the sum of upper bounds it admitted, not spend. Every hold was released, and no attempt charged more than its estimate. The run found that the reranker returns scores already in [0, 1] and reports its input tokens in `meta`, both unlike its docs (see `config/limits.ts`). Run 7e0c940a checked the corrected adapter with one real rerank (0.01 N). Run 73b5daa0 checked that a query filtered to another key returns none of this key's vectors (0 N). M6 integration total: 114.04 N.
| 2026-12-15 23:33 | a7cf32fd | 0.00 | 0.00 |
| 2026-12-15 23:40 | 14339b03 | 4.57 | 4.46 |
| 2026-12-16 00:34 | 6da475f9 (M7 wer-compare) | 526.62 | 526.62 |
| 2026-12-16 00:45 | 255fa53d (M7 retrieval sentence) | 521.28 | 208.04 |
| 2026-12-16 00:45 | 99454280 (M7 retrieval tokens) | 0.00 | 0.00 |
| 2026-12-16 00:52 | bad587ab (M7 retrieval sentence) | 171.04 | 44.45 |
| 2026-12-16 00:52 | e7dad4ed (M7 retrieval tokens) | 152.36 | 38.73 |
| 2026-12-16 00:52 | 6e2f3bbd (M7 retrieval time) | 152.40 | 36.16 |
