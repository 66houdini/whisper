# M0 design: feasibility spike + scaffold

Date: 2026-11-13. Status: approved by the project owner in conversation.

## Intent

The project is a budget-aware audio ingestion + RAG pipeline on the Cloudflare
Free plan, built as a portfolio piece for senior backend roles. Its substance is
ingestion semantics, Neuron-budget scheduling and measured retrieval quality.

M0 exists because the audio chunking strategy is the highest technical risk:
Workers has no ffmpeg and 10 ms CPU on Free. M0 replaces assumptions with
measurements before any design depends on them.

## Goals

- Every Free-plan limit, Neuron rate, model ID, input format and response shape
  the project relies on is verified against current Cloudflare docs and recorded
  in `config/limits.ts` with source URL and date checked.
- A repo scaffold: git, strict TypeScript, pnpm, vitest, wrangler config, CI.
- A measured answer to: can Whisper be called from inside a Workflow step on the
  Free plan for a 60 s clip and a 5 min clip, and at what CPU time, wall time,
  request size, Neuron cost and response shape.
- `docs/spike.md` with the measurements and a chunking recommendation.

## Non-goals

- No `src/core/` logic, ledger, scheduler or simulator (M1, M2).
- No production pipeline code. The spike is throwaway and lives in `spike/`.

## Anti-goals

- Guessing a limit or an API shape. Anything unverifiable is marked unverified.
- Silently working around a conflict between the project spec and current docs.
  Conflicts are flagged to the owner.
- Any production-readiness claim.

## Constraints

- Cloudflare Free plan only. Skip any model that needs a paid billing method.
- If R2 needs a card on file, stop and ask.
- Test audio is public domain (LibriVox), cut locally with ffmpeg.
- The owner logs in to Cloudflare themselves; deploying the spike Worker and
  spending roughly 250-300 Neurons is approved.

## Approaches

1. **Deployed spike on the real Free plan (picked).** A throwaway Worker plus
   Workflow deployed to the owner's account. Only this enforces the real 10 ms
   CPU limit and bills real Neurons, which are the two facts being measured.
2. **Local `wrangler dev` only.** Rejected: local dev does not enforce CPU
   limits, so it cannot answer the main question.
3. **Docs-only analysis, no spike.** Rejected: the spec requires measured facts,
   and the docs do not state CPU cost of passing audio bytes to the AI binding.

## Decided by the owner

- Milestone order, the stop after M0, and the measurements to record.
- Chunking options to evaluate: (a) client-side pre-splitting in the CLI,
  (b) byte-range splitting, (c) whole short files.

## Left to the builder (my calls)

- Spike lives in `spike/` with its own wrangler config so it can be deleted.
- Audio reaches the spike via R2 if R2 is usable without a card, else via the
  request body.
- CPU time is read from `wrangler tail` / dashboard invocation logs; wall time is
  measured in-step.
- Both `@cf/openai/whisper` and `whisper-large-v3-turbo` are measured if their
  IDs and Free availability are confirmed.
- CI is GitHub Actions: install, typecheck, test.
