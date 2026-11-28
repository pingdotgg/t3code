# gils-voice (cloud part of the voice server)

Cloudflare Worker `gils-voice` on the shared Gils account, https://gils-voice.gils.workers.dev. Production only, no staging. The hosts' voice servers (`../`) call it; phones never do.

- **Transcription:** Workers AI `@cf/openai/whisper-large-v3-turbo`, VAD on, the vocabulary prompt as `initial_prompt`.
- **Daily cap:** `DAILY_CAP_SECONDS` in `wrangler.jsonc` (12000 s = 200 audio minutes = 9,326 neurons). Seconds are booked in one SQLite Durable Object before the model runs and never given back; a longer length measured by the model is booked on top. A full day answers 429 `cap-reached` and the hosts fall back to whisper.cpp until 00:00 UTC, when Workers AI resets its free neurons. Workers AI's 10,000 free neurons a day (about 214 audio minutes) belong to the whole account: regie books at most 10 min in production plus 2 min for local runs (regie#69), voice gets the rest (200 + 10 + 2 = 212). `test/account.test.ts` pins that sum, so raise neither cap alone; gils-budget remains the account-wide brake and may take the AI binding away (503 `ai-unavailable`, hosts fall back as well).
- **Vocabulary:** the shared copy every host caches (`GET/PUT /v1/vocabulary`, revisions with optimistic concurrency, last 50 kept).
- **Auth:** `Authorization: Bearer <gils-hosts token>`. The Worker asks gils-hosts (service binding) whether the token is valid and caches a yes for 10 minutes, so there is no second secret and a rotation of `HOSTS_TOKEN` reaches it on its own. gils-hosts down means 503 `auth-unavailable`, and hosts transcribe locally.

| Call                                                         | Body                                             | Answer                                                                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /health` (public)                                       |                                                  | `{ ok }`                                                                                                                                   |
| `POST /v1/transcribe`                                        | `{ audio: base64, seconds, language?, prompt? }` | `{ text, segments: [{ start, end, text, avg_logprob, no_speech_prob }], duration, durationAfterVad, language, budget }`; 429 `cap-reached` |
| `GET /v1/budget`                                             |                                                  | `{ day, usedSeconds, capSeconds }`                                                                                                         |
| `GET /v1/vocabulary`                                         |                                                  | `{ revision, prompt, corrections, author, savedAt }` (revision 0: none saved yet)                                                          |
| `PUT /v1/vocabulary`                                         | `{ baseRevision, prompt, corrections, author }`  | the saved revision; 409 with the current one when `baseRevision` is stale                                                                  |
| `GET /v1/vocabulary/history`, `GET /v1/vocabulary/:revision` |                                                  | earlier revisions                                                                                                                          |

## Commands

```sh
pnpm install
pnpm check            # typecheck + vitest
pnpm run deploy       # production, from a clean origin/main only (needs a wrangler login of the Gils account)
```

Check today's use from any host: `curl -H "Authorization: Bearer $(cat ~/.gils-hosts/token)" https://gils-voice.gils.workers.dev/v1/budget`.
