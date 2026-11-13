# M0 feasibility spike: Whisper from a Workflow step on the Free plan

Run on 2026-11-13 against a Workers Free account, wrangler 4.162.0, compatibility
date 2026-11-01 with `nodejs_compat`. The spike code is in [`spike/`](../spike/) and
is throwaway. Each configuration was run **once**, so every number below is a single
observation, not a distribution.

## What was run

A Worker with a Workflow (`SpikeWorkflow`, one `step.do("transcribe")`, retries off)
and a SQLite Durable Object used as the audio store, because R2 was not confirmed
usable without a subscription checkout. Audio is a public-domain LibriVox recording
of *The Art of War* chapters 1-2 (<https://archive.org/details/art_of_war_librivox>),
cut with ffmpeg to mono 16 kHz, starting 30 s in:

| Clip | Format | Bytes |
|---|---|---|
| clip60.mp3 | MP3 32 kbps | 240,646 |
| clip300.mp3 | MP3 32 kbps | 1,200,694 |
| clip60.wav | PCM 16-bit | 1,920,156 |
| clip300.wav | PCM 16-bit | 9,600,156 |

## Results: transcription calls

Wall time is measured around the `env.AI.run` call inside the step.

| Clip | Model | Encoding | Via | Request bytes | Inference wall | Response bytes | Outcome |
|---|---|---|---|---|---|---|---|
| clip60.mp3 | `@cf/openai/whisper` | number array | Workflow step | not measured | 21.7 s | 7,519 | ok, 130 words |
| clip60.mp3 | `@cf/openai/whisper` | `Uint8Array` | Workflow step | 240,646 | 0.1 s | n/a | **rejected**, error 5006 |
| clip60.mp3 | `whisper-large-v3-turbo` | base64 | Workflow step | 320,864 | 13.3 s | 14,907 | ok, 134 words |
| clip300.mp3 | `@cf/openai/whisper` | number array | Workflow step | not measured | 41.6 s | 47,186 | ok, 800 words |
| clip300.mp3 | `whisper-large-v3-turbo` | base64 | Workflow step | 1,600,928 | 14.7 s | 79,999 | ok, 757 words |
| clip60.wav | `whisper-large-v3-turbo` | base64 | Workflow step | 2,560,208 | 2.7 s | 12,215 | ok, 129 words |
| clip60.mp3 | `@cf/openai/whisper` | number array | plain fetch handler | not measured | 14.1 s | 7,519 | ok, 22 ms CPU |

The binary rejection text was: `AiError: 5006: Error: oneOf at '/' not met ... required
properties at '/' are 'audio'`. The docs list a binary input for `@cf/openai/whisper`;
through the Workers binding a `Uint8Array` was rejected and `{ audio: number[] }`
was accepted. `ArrayBuffer` and stream inputs were not tried.

**Not run:** clip300.wav through a model (see "Neurons" below for why). The largest
request a model accepted in this spike is therefore 2,560,208 bytes of base64. The
upper limit is still unknown.

## Results: CPU time

`wrangler tail` reported CPU time for fetch-handler, Durable Object and Workflow
`run` invocations. Workflow events arrive only when the instance is torn down, a
minute or more after the step returns, and were captured for three of the five
successful Workflow rows:

| Row | CPU for the whole `run` invocation | Invocation wall | Outcome reported by tail |
|---|---|---|---|
| clip300.mp3, `whisper`, number array | 89 ms | 117.8 s | `canceled` |
| clip300.mp3, turbo, base64 | **13 ms** | 88.3 s | `canceled` |
| clip60.wav, turbo, base64 | 27 ms | 76.0 s | `canceled` |

All three instances reported status `complete` with correct output. The `canceled`
outcome, the long invocation wall time (against 2.7-41.6 s of inference) and an
"RPC stub was not disposed" warning are unexplained. The figure is per `run`
invocation, not per step: it includes Workflows engine overhead and the spike's own
`JSON.stringify` of the response. The two 60 s MP3 Workflow rows have no captured
event.

**The recommended configuration (300 s MP3, turbo, base64) used 13 ms CPU, above the
documented 10 ms limit.** It completed, but it is not inside the limit.

To separate out the encoding cost, a zero-Neuron route loaded each clip and encoded
it in a fetch handler without calling a model:

| Clip | Bytes | Number array (for `whisper`) | base64 via `Buffer` (for turbo) |
|---|---|---|---|
| clip60.mp3 | 240,646 | 9 ms | 1 ms |
| clip300.mp3 | 1,200,694 | 32 ms | 5 ms |
| clip60.wav | 1,920,156 | 126 ms | 10 ms |
| clip300.wav | 9,600,156 | 413 ms | 32 ms |

These are caller-side figures. They exclude the Durable Object's own CPU for the
read, which tail reports as a separate invocation: 0-1 ms for clip60.mp3, 2-6 ms for
clip300.mp3, 4-7 ms for clip60.wav and 32-33 ms for clip300.wav. They also exclude
the cost of serialising the input into the AI binding call: the full `whisper` call
on clip60.mp3 from a fetch handler cost 22 ms CPU against 9 ms for encoding alone,
and the in-Workflow figures above are about 2.7x the encode-only figures.

Two observations about the 10 ms limit:

- Fetch-handler invocations at 22 ms, 126 ms and 413 ms CPU all completed with
  outcome `ok`. The Free-plan limit was not enforced per invocation at this volume.
- Workflow `run` invocations at 13 ms, 27 ms and 89 ms CPU produced complete,
  correct results.

Both are observations from a handful of requests. The design must still budget to
the documented 10 ms, and on that basis a 300 s chunk has no headroom.

## Results: response shapes

`@cf/openai/whisper` returns `text`, `vtt`, `word_count`, `words`. Word items are
`{ word, start, end }` in seconds. No duration and no usage field.

`@cf/openai/whisper-large-v3-turbo` returns `transcription_info`, `text`,
`word_count`, `segments`, `vtt`, `usage`.

- `transcription_info`: `{ language, language_probability, duration, duration_after_vad }`.
- Segment keys: `start, end, text, temperature, avg_logprob, compression_ratio,
  no_speech_prob, words, word_count`. Word items are `{ word, start, end }`, with a
  leading space in `word`.
- `usage`: includes **`neurons`**, the billed amount for the call. This field is not
  in the documented output schema.

All responses were far below the 1 MiB step-result limit: 80 KB for five minutes
with word-level timestamps, which extrapolates to roughly an hour of audio per MiB.

## Neurons

| Call | Estimate (minutes x rate) | Reported in `usage.neurons` |
|---|---|---|
| turbo, 60 s (clip60.wav run; the clip60.mp3 run predates usage capture) | 46.63 | 46.630 |
| turbo, 300 s | 233.15 | 233.151 |
| Llama fp8-fast, 56 in / 13 out tokens | 0.684 | 0.684 |
| whisper, 60 s | 41.14 | not reported |
| whisper, 300 s | 205.70 | not reported |

Where the API reports Neurons, the pricing-table estimate matched to three decimal
places. Estimated total for the spike: about **616 Neurons** (two `whisper` 60 s, one
`whisper` 300 s, two turbo 60 s, one turbo 300 s, two Llama probes; the rejected
binary call is assumed unbilled).

This is about double the 250-300 Neurons quoted to the owner before the spike: the
quote missed that the matrix had two 5-minute rows. To limit the overrun, the planned
clip300.wav model call (another 233) was replaced by clip60.wav.

**Dashboard reconciliation: pending.** The owner needs to read today's usage from the
Workers AI dashboard so estimate-vs-actual drift can be recorded here.

## Llama probe

`@cf/meta/llama-3.1-8b-instruct-fp8-fast` exists and runs on Free; the response names
the served model as `@cf/meta/llama-3.1-8b-fast-v2`. Two things differ from what the
project spec assumed:

- The response is an OpenAI-style chat completion (`choices[0].message.content`,
  `usage.prompt_tokens`, `usage.completion_tokens`, `usage.neurons`). It also carries
  a top-level `response` field, which came back as an **already-parsed object**
  (`{ ok: true, word: "spike" }`), not a string, when the content was JSON.
- `response_format: { type: "json_object" }` was accepted without error, but the
  output was identical to the plain call, so this run does not show that it
  constrains anything. Defensive parsing is still required.

## Chunking strategy

| Option | Assessment against the measurements |
|---|---|
| (a) Client-side pre-splitting in the CLI | Splitting and re-encoding happen where ffmpeg exists. A 5-minute 32 kbps mono MP3 chunk is 1.2 MB, costs about 5 ms CPU to base64 (13 ms for the whole Workflow invocation), and transcribed in 14.7 s wall on its one run, with an 80 KB response. Size and response are well inside limits; CPU is slightly over the documented 10 ms at 300 s. |
| (b) Byte-range splitting in the Worker | WAV at 16 kHz is 1.9 MB per minute: 10 ms CPU per minute of audio just to base64, and it only applies to WAV uploads. MP3 frame-boundary splitting needs a byte scan of the file in the Worker, which is CPU the Free plan does not have, and breaks on VBR files without more parsing. |
| (c) Whole short files | Works up to at least 5 minutes. It is the one-chunk case of (a), not a separate strategy. |

**Recommendation: (a), with (c) as its single-chunk case.** The CLI normalises to
mono 16 kHz 32 kbps MP3 and splits into chunks (length discussed below) with a 2 s overlap;
the Worker never parses audio. Reasons:

1. It is the only option that was measured end to end, and the only one whose CPU
   cost can be tuned down by choosing a shorter chunk.
2. It keeps audio parsing out of the 10 ms budget entirely.
3. Chunk boundaries and durations are known exactly at upload, so the `plan` step can
   compute cost without probing the file.

Costs of this choice: the CLI needs ffmpeg installed; `POST /v1/ingest` must accept a
set of chunk objects plus a manifest rather than one file; and the content hash for
dedup has to be defined over the original file (computed client-side) or over the
ordered chunk hashes. These are changes to the ingest design and need the owner's
approval.

**Seams.** Proposal: 2 s overlap, absolute time = chunk start + word time, and at
assembly drop words from the later chunk whose midpoint falls before the seam
midpoint. Overlap is billed as audio, about 1.5 Neurons per seam on turbo. This is a
proposal for M1's chunking tests, not something the spike measured.

**Chunk length.** 300 s is the largest size tested, not a safe default: it measured
13 ms CPU per Workflow invocation against a 10 ms limit, and a lost attempt costs
233 Neurons, 2.3 % of the day. If CPU scales with bytes as the encode table suggests,
a chunk of roughly 120 s (about 480 KB) would sit under 10 ms, but no chunk between
60 s and 300 s was run through a Workflow with CPU captured. The chunk length should
be a config value, start at 120 s, and be confirmed with a measured run early in M3.

## Model recommendation

Use `whisper-large-v3-turbo` as the default transcriber, keeping `@cf/openai/whisper`
for the M7 comparison:

- base64 input was 6x to 13x cheaper in CPU than the number array `whisper` requires
  (13 ms against 89 ms for the 300 s clip inside a Workflow).
- It returns `duration` and `usage.neurons`, so the ledger can commit the reported
  amount instead of an estimate. `whisper` returns neither.
- On the 300 s clip it took 14.7 s against 41.6 s. On 60 s clips the single runs
  overlap (turbo 13.3 s and 2.7 s; `whisper` 21.7 s and 14.1 s on identical input),
  so no speed claim is made there.
- It costs 13 % more per audio-minute (46.63 against 41.14).

On the one passage compared, turbo transcribed "conditions obtaining" where `whisper`
produced "conditions of taining". That is an anecdote; WER is M7's job.

## Decisions (owner, 2026-11-13)

- **Approved:** chunking option (a), client-side pre-splitting in the CLI, with the
  ingest API accepting a set of chunks plus a manifest. Starting chunk length 120 s,
  as a config value, to be confirmed by a measured run early in M3.
- **Approved:** `whisper-large-v3-turbo` as the default transcriber; `@cf/openai/whisper`
  is kept for the M7 comparison.
- Still open: items 3, 4 and 6 below.

## Open items for the owner

1. **Approve chunking option (a)** and the ingest API change it implies.
2. **Approve turbo as the default transcriber.**
3. **R2:** the docs say a subscription checkout is required. Either confirm R2 on the
   account, or approve a SQLite Durable Object as the `ObjectStore` implementation.
   The spike stored and read a 9.6 MB file that way: 16 ms caller and 21 ms DO CPU to
   write, 32-33 ms DO CPU to read. A 1.2 MB chunk read cost 2-6 ms of DO CPU.
4. **Read the Workers AI dashboard** for 2026-11-13 so drift can be recorded.
5. **Llama response shape** differs from the spec's assumption (see above); the
   `ModelClient` adapter will read `choices[0].message.content` and `usage`.
6. **Delete the deployed `whisper-rag-spike` Worker** once this is signed off.

## Not established by this spike

- The maximum audio request size either model accepts.
- CPU per individual step (only whole-`run` figures, for three rows), and whether the
  10 ms limit is enforced under sustained load.
- Why tail reports Workflow invocations as `canceled` with long wall times.
- The cost of reading audio from R2 inside a step (R2 was not used).
- What an oversize request looks like: no size-limit error was ever triggered.
- Behaviour on noisy, accented or non-English audio.
- Whether `usage.neurons` matches the dashboard.
- Variance: every row is one run.

Full model responses were not kept, only the samples and counts above. The raw result
and tail logs are in a git-ignored working directory, because the tail log contains
the account subdomain and client IP.
