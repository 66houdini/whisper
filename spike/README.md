# M0 feasibility spike (throwaway)

This directory exists only to measure what happens when Whisper is called from a
Workflow step on the Cloudflare Workers Free plan. Findings are in
[`docs/spike.md`](../docs/spike.md). Nothing in `src/` imports from here, and the
deployed `whisper-rag-spike` Worker should be deleted once M0 is signed off.

## Test audio

- Work: *The Art of War*, Sun Tzu (trans. Lionel Giles), LibriVox recording, chapters 1-2.
- Source: <https://archive.org/details/art_of_war_librivox>, file `art_of_war_01-02_sun_tzu_64kb.mp3`.
- Licence: public domain (`http://creativecommons.org/licenses/publicdomain/`, per the archive.org item metadata).

`scripts/make-clips.sh` downloads the file and cuts 60 s and 300 s clips (mono,
16 kHz) as 32 kbps MP3 and 16-bit PCM WAV, starting 30 s in to skip the disclaimer.

## Running it

```bash
bash spike/scripts/make-clips.sh
pnpm exec wrangler deploy -c spike/wrangler.jsonc
pnpm exec wrangler secret put SPIKE_TOKEN -c spike/wrangler.jsonc
```

Every request needs the `x-spike-token` header, because the Worker spends Neurons.

| Route | Purpose |
|---|---|
| `PUT /audio/:name` | store a clip (raw body) in a SQLite Durable Object |
| `POST /run` | `{ name, model: "whisper"\|"turbo", encoding: "array"\|"binary"\|"base64", via: "workflow"\|"direct" }` |
| `GET /result/:id` | Workflow instance status and output |
| `POST /probe-llm` | one tiny completion on the Llama ID, with and without JSON mode |
| `POST /encode/:name/:encoding` | load and encode only (no model call), to read CPU cost from `wrangler tail` |
