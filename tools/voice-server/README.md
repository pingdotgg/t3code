# Voice server

Transcribes recordings from the Android app and sends them into T3 Code threads. The app sends a recording to the cloud first ([cloud/](cloud/README.md#phones)) and to a host only when the cloud cannot take it (daily cap, failure, too long) or no cloud token is there yet. It runs next to T3 Code on every host and changes nothing in it: messages go out through the `t3` CLI, so a busy thread gets them as its next turn.

## Engines

`engines` in `config.json` sets the order (default `["cloud", "local"]`); a failing engine hands the recording to the next. **Only a host with an NVIDIA GPU runs `local`**: `install.sh` sets every other Linux host to `["cloud"]`, also on an existing config at each update (t3code#175: pop-os and debian-nils are too weak for it). Such a host never starts whisper-server, makes no live preview and has no transcription model; its whisper.cpp build serves only the Silero speech gate. When the cloud fails there, the job ends failed at once with `elsewhere: true`, and the phone moves the recording to the next connected host, so it reaches one with whisper.cpp.

`"livePreview": false` in `config.json` turns the preview off on a host that runs `local` (gerrit-pc since 2026-11-29: the cloud is enough, whisper should run only when the cloud fails). The phone still streams the audio, so the final upload stays short, but no preview text comes back and nothing warms whisper-server up; it starts only when the local engine takes a recording.

- `cloud`: Workers AI `whisper-large-v3-turbo` through the `gils-voice` Worker ([cloud/](cloud/README.md)), with the vocabulary prompt as initial prompt and VAD on. The Worker holds a daily cap below Workers AI's free neurons, shared by all hosts; once it is reached, that host skips the cloud until 00:00 UTC. The bearer token is the host's gils-hosts token (`~/.gils-hosts/token`, `cloud.tokenFile` overrides it), so no Cloudflare credential sits on a host. Workers AI fails now and then and answers the next call fine, so a transient failure (`ai-failed`, another 5xx, a timeout of 15 s plus a quarter of the audio length, a dropped connection) is tried once more before `local` takes over; the log line carries the Worker's `detail`. Cap, auth, `ai-unavailable` and bad-request answers go to `local` at once.
- `local`: whisper.cpp on this host's NVIDIA GPU (a CPU build at lowered priority only where a GPU host lacks the CUDA toolkit and Vulkan headers). Used when the cloud is unreachable, errors, or the cap is reached, and always for the live preview (none on a cloud-only host): a preview runs its window again and again, which on Workers AI would cost several times the recording.

The quality gates are the same for every engine: the Silero gate runs first (a recording without speech reaches no engine, so no invented text and no cloud minutes), then the "mostly guessed" check on the segment scores.

Needs Node 24, ffmpeg with libopus, a whisper.cpp build, a model such as `ggml-large-v3-turbo-q5_0.bin` and the Silero model `ggml-silero-v6.2.0.bin`.

## Install and update

Linux (systemd user service `t3-voice`; builds whisper.cpp and downloads both models on the first run; with an NVIDIA GPU it builds for CUDA when the toolkit (`nvcc`) is there, else for Vulkan when `libvulkan-dev` and `glslc` are installed, otherwise for the CPU):

```sh
tools/voice-server/scripts/install.sh
```

Windows (scheduled task `T3VoiceServer`):

```powershell
.\scripts\install.ps1 -WhisperDirectory C:\path\to\whisper -Model C:\path\to\model.bin -Ffmpeg C:\path\to\ffmpeg.exe -VadModel C:\path\to\ggml-silero-v6.2.0.bin
```

Both copy the service to `~/.t3-voice/app`, write `~/.t3-voice/config.json` once and log to `~/.t3-voice/service.log`. **To update, rerun the same script without arguments** from a fresh checkout of `main`: config, vocabulary and jobs stay, and the restart waits while `~/.t3-voice/live` holds a recording in progress (`--now` / `-Now` skips that). An existing config gets no new keys; without `engines` it uses the default order.

## How the phone reaches it

The service listens on loopback only. At start it writes `~/.t3-voice/t3-link.json` with its port, a fresh token and the environment it sends into. The T3 server of that environment reads the file and proxies `/api/voice/*` here, so the phone uses the connection it already has to T3 (LAN, Tailscale or T3 Connect) and needs no pairing. A T3 server of another environment, such as a dev server, offers no voice service.

The phone also gets its cloud token here: `POST /v1/cloud` asks the `gils-voice` Worker for a device token with this host's token and answers `{ url, expiresAt }` (404 on a host without one, 502 when the Worker refuses).

The name in `[Voice message from Nils]` is the author name set on the phone. Clients hide the marker. Without a name the marker stays `[Voice message]`.

## How it behaves

- Recordings run one at a time, in order.
- The model loads when a recording starts and unloads after two minutes without use (`whisperIdleSeconds`), so an idle PC holds no RAM or VRAM for it. If that server fails, the job falls back to `whisper-cli`.
- While someone records, the app streams the growing file and shows a live preview. It is a quick, greedy pass that yields to finished recordings; the text that counts always comes from the full upload. That upload sends only what the preview has not received yet; the service joins both and checks size and SHA-256 of the whole recording, and on a mismatch the phone sends the whole file. `service.log` notes each upload with its size, the part taken from the preview and its duration. Preview audio is deleted when the upload arrives, after five idle minutes, or at the next service start.
- The phone gets its success only after the audio is on disk here; jobs survive a restart of the service.
- A failing transcription retries, then ends as failed with the audio kept. Sending retries for as long as T3 is unreachable; a chat this service cannot address fails at once. A job that ends failed with its words lets the phone send them into the chat's outbox itself, so a transcript is never lost to a stuck service.
- A busy or unreachable host does not hold a recording up: when the host stops answering or taking the upload for 45 s, fails a transcription once, or transcribes far past its usual time, the phone moves the recording to the next connected host that has not had it. The phone first claims the job back (`/claim`, so the old host never sends it; it keeps asking until that host confirms), the new host only transcribes, and the phone sends the words into the thread through its own outbox. If the old host sent the message after all, the moved copy is dropped.
- A recording whisper mostly had to guess (a covered or distant mic, heavy noise) ends as failed at once instead of sending invented words. Retry on the phone transcribes it anyway.
- Once the audio is here the phone is done: this service sends every message, also one that steers the running agent (`t3 thread send --mode auto`) and a dictation the app hands over when its message was sent from the composer before the words arrived (`POST /v1/jobs/:id/send`). Only messages with attachments or for a chat that does not exist yet still leave from the phone. Steering needs a T3 CLI with `--mode`; the installer uses the one the desktop app installs (`~/.t3/bin/t3.cmd`), and `t3Command` in `config.json` overrides it.
- The phone shows a percentage. `GET /v1/jobs/:id` carries `progress`: during an upload the bytes received so far (a 404 body, because the job does not exist before the whole recording is on disk), during a transcription an estimate. Whisper and Workers AI answer only once, so the estimate is the time spent over the time this engine usually needs for that much audio; it stops below 100 % and never moves back when the job falls back to another engine. Each host learns its engines' speed from recordings of 8 s or more and keeps it in `speed.json`.
- Finished jobs are removed after 14 days.

## Vocabulary

One shared vocabulary for all hosts lives in `gils-voice` (revisioned, last 50 kept). Each host pulls it into `~/.t3-voice/vocabulary.json` at start and every 5 minutes and reads that file for every recording, so a host keeps transcribing with its last copy when the Worker is out of reach. Edit it from any host with the `voice-vocabulary` skill:

```sh
node ~/.t3-voice/app/src/main.ts vocabulary pull      # fetch the shared copy into vocabulary.json
# edit ~/.t3-voice/vocabulary.json
node ~/.t3-voice/app/src/main.ts vocabulary push --author Nils   # exit 2: someone saved in between, pull and redo
node ~/.t3-voice/app/src/main.ts vocabulary show
```

Whisper has no real dictionary, so the vocabulary works in two steps.

- `prompt` is text whisper continues from. Write a sentence that uses the names: it works clearly better than a bare list. Keep it short, whisper reads at most 224 tokens.
- `corrections` maps a right spelling to what whisper writes instead, for names the prompt does not fix. Only whole words are replaced, in any case.

```json
{
  "prompt": "Gespräch über unsere Apps Pidohr und dialed.",
  "corrections": { "Pidohr": ["Pidor"] }
}
```

Do not pass `-mc 0` in `whisperArgs`: whisper.cpp then drops the prompt without a word. A prompt can also be repeated back on audio without speech, which the Silero gate catches, so keep `-VadModel` set.

## Tests

```sh
node --test test/*.test.ts
```
