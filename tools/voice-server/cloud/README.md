# gils-voice (cloud part of the voice server)

Cloudflare Worker `gils-voice` on the shared Gils account, https://gils-voice.gils.workers.dev. Production only, no staging. The hosts' voice servers (`../`) call it, and the Android app sends its recordings here first, so no host has to be reachable (t3code#240).

- **Transcription:** Workers AI `@cf/openai/whisper-large-v3-turbo`, VAD on, the vocabulary prompt as `initial_prompt`.
- **Daily cap:** `DAILY_CAP_SECONDS` in `wrangler.jsonc` (12000 s = 200 audio minutes = 9,326 neurons). Seconds are booked in one SQLite Durable Object before the model runs and never given back; a longer length measured by the model is booked on top. A full day answers 429 `cap-reached` and the hosts fall back to whisper.cpp until 00:00 UTC, when Workers AI resets its free neurons. Workers AI's 10,000 free neurons a day (about 214 audio minutes) belong to the whole account: regie books at most 10 min in production plus 2 min for local runs (regie#69), voice gets the rest (200 + 10 + 2 = 212). `test/account.test.ts` pins that sum, so raise neither cap alone; gils-budget remains the account-wide brake and may take the AI binding away (503 `ai-unavailable`, hosts fall back as well).
- **Vocabulary:** the shared copy every host caches (`GET/PUT /v1/vocabulary`, revisions with optimistic concurrency, last 50 kept).
- **Problem analytics** (t3code#239): `POST /v1/analytics/{batch,beacon,delete}` is the T3 server's way into Gils Analytics. Every T3 server forwards its clients' batches (RPC `analytics.forward`) here with its host token; `src/analytics.ts` checks them against the plan in `packages/client-runtime/src/problemAnalytics/plan.ts` and hands them to the `ANALYTICS` service binding (`gils-analytics`, entrypoint `AnalyticsIngest`). Deploy after every change to that plan, or new events wait in the service's quarantine.
- **Auth:** `Authorization: Bearer <gils-hosts token>`. The Worker hashes the token (SHA-256 hex) and looks it up in the secret `HOST_TOKEN_HASHES` (JSON `[{ hash, host, role }]`), so it never calls gils-hosts and a check costs nothing. The home repo's `tools/hosts/token.mjs sync-voice` reads the hashes from the registry (`GET /tokens/hashes`, admin) and sets the secret; `issue` and `revoke` run it on their own. A token issued while the sync failed gets 401 until the next `sync-voice`.
- **Access layer:** `src/access.ts` declares every route with its action and the actor kind it admits (host, device, or public with a reason) and decides each request before it runs; anything else is 401 or 404. It logs one `{"evt":"access",...}` line per deny, failure and allowed write (ids only). Workers Logs keeps only these lines: invocation logs are off because a phone's URL carries its device token. Data leaves only through the bindings in `src/outbound.ts`; `test/access.test.ts` checks all of this.

| Call                                                         | Body                                             | Answer                                                                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /health` (public)                                       |                                                  | `{ ok }`                                                                                                                                   |
| `POST /v1/transcribe`                                        | `{ audio: base64, seconds, language?, prompt? }` | `{ text, segments: [{ start, end, text, avg_logprob, no_speech_prob }], duration, durationAfterVad, language, budget }`; 429 `cap-reached` |
| `GET /v1/budget`                                             |                                                  | `{ day, usedSeconds, capSeconds, days }`; `days`: earlier booked days of the last month, `{ day, usedSeconds }`, oldest first              |
| `GET /v1/vocabulary`                                         |                                                  | `{ revision, prompt, corrections, author, savedAt }` (revision 0: none saved yet)                                                          |
| `PUT /v1/vocabulary`                                         | `{ baseRevision, prompt, corrections, author }`  | the saved revision; 409 with the current one when `baseRevision` is stale                                                                  |
| `GET /v1/vocabulary/history`, `GET /v1/vocabulary/:revision` |                                                  | earlier revisions                                                                                                                          |
| `POST /v1/devices`                                           | `{ label? }`                                     | 201 `{ id, expiresAt, token }`: a device token for a phone, valid 90 days                                                                  |
| `GET /v1/devices`, `DELETE /v1/devices/:id`                  |                                                  | the device tokens handed out (without the tokens), revoke one                                                                              |

## Phones

A phone speaks the job protocol of a host's voice service (`../src/httpServer.ts`) under `/d/<device token>/v1/...`: `GET /v1/info`, `PUT /v1/jobs/:id` (the outbox's metadata line, then the AAC), `GET /v1/jobs/:id`, `POST /v1/jobs/:id/ack|retry|claim`. The token sits in the path because the app's background upload only knows a base URL; an unknown or expired token gets 401 and the phone fetches a new one. It gets the token from any host it is signed in to: `POST /api/voice/v1/cloud` on the T3 server, which the host's voice service answers by calling `POST /v1/devices` with its own token. Only the SHA-256 of a device token is stored.

- **Transcription** runs inside the PUT: the phone's AAC goes to Workers AI as it is (its VAD turns silence into empty text), with the same unclear check, corrections and noise filter as the hosts (`src/domain/transcript.ts`). The job is always a draft: the phone sends the words into the thread itself.
- **Fallback:** past the daily cap, without the AI binding, after two failed runs or for a recording over 7.5 MB the job fails with `elsewhere: true`, and the phone moves the recording to a connected host at once. Hosts without whisper.cpp pass it on the same way, so it ends on the one that has it (gerrit-pc).
- Jobs are kept in the Durable Object until the phone acknowledges them, at most two days.

## Commands

```sh
pnpm install
pnpm check            # typecheck + vitest
pnpm run deploy       # production, from a clean origin/main only (needs a wrangler login of the Gils account)
```

Check today's use from any host: `curl -H "Authorization: Bearer $(cat ~/.gils-hosts/token)" https://gils-voice.gils.workers.dev/v1/budget`.
