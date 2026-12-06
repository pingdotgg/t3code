# Voice input

Dictate into the composer, citation comments, diff/file annotations, PR comments, and desktop browser annotations. Transcripts land in your draft for review—nothing is sent to an agent until you submit.

## Choose where audio goes

- **Web and desktop**: Nothing is recorded or sent until you choose a destination in **Settings → Voice → Transcribe with**:
  - **On this Mac (Apple Speech)** (macOS 26+ desktop): Transcribes locally on your Mac (silence filtering and filler removal unavailable; dictionary applies only with cleanup enabled).
  - **A connected environment**: Sends audio over your authenticated connection to transcribe locally on that host and discards the audio. Never silently fails over to another host.
  - **Cloud providers (OpenAI, Grok Voice Transcribe, OpenRouter, ElevenLabs)**: Configure an API key (or [secret reference](./secrets.md)) on an environment to forward recordings to that provider. For OpenRouter you can choose **Sign in with OpenRouter** instead of pasting a key. Dictation starts on a default OpenRouter model; each user can pick another from its live STT catalog in **Settings → Voice**, and T3 Code requests zero data retention.
- **Mobile (iOS and Android)**: Transcribes on-device by default (iOS 26+ or Android 12+ with compatible Google speech services; first use may download a speech model, then works offline). To transcribe on a paired environment or cloud provider instead, configure **Settings → Voice → Transcribe on**. Keep T3 Code open while dictating on Android.

## Set up a local transcription model

In **Settings → Voice → Transcription**, filter by language, download a model, and select **Use model** (reuses matching files from Handy or the Hugging Face cache, or link an existing file via **Use existing**—Core ML/ONNX/MLX builds aren't supported).

- **Advanced**: Configure GPU/CPU (**Auto** falls back to CPU once on GPU error), idle unload timeout, and **Streaming transcription** (disable if live preview lags).
- **Unload now** in **Advanced** frees the loaded model from memory while the engine is idle. The model stays downloaded and selected and loads again when you next transcribe.

## Dictate and shortcuts

- Press the microphone button or `mod+shift+d` to start/stop (`Esc` discards; max recording length: **5 minutes**).
- Configure tap vs. hold behavior in **Settings → Voice → Dictation shortcut** (**Auto**, **Hold**, or **Toggle**), or remap the chord in [Keybindings](./keybindings.md).
- Pressing **Send** (or Save/Comment/Submit) while recording finishes transcription and submits automatically.

## Improve recognition and cleanup

- **Language & translation**: Pick a language or **Auto** (plus **Translate to English** where supported).
- **Personal & project dictionaries**: Add custom terms and common misspelling aliases in **Settings → Voice** (device-level) or scoped to a project/environment (up to 100 combined entries; project entries take priority).
- **Silence filtering & filler removal**: Skip silence (on by default) and strip hesitation words.
- **Transcript cleanup** (off by default): Sends the finished transcript and surrounding draft text (never audio) to your [text generation model](./text-generation.md) (or a dedicated **Cleanup model**) to fix punctuation, numbers, and spoken self-corrections (optionally using a custom **Correction cue** like "scratch that"). Press **Skip** during cleanup to insert raw text.

## Microphones and testing

- **Microphone priority**: Rank built-in, wired, Bluetooth, and CarPlay (iOS) devices in **Settings → Voice**—T3 Code uses the first connected device in the list.
- **Test**: Use **Test microphone** (local 10-second loopback, no transcription) to verify input, and **Test model** to preview raw transcription without cleanup.
- Browser recording requires **HTTPS** or `localhost`—for plain-HTTP remote servers, use the desktop app.

## Quick voice button (server Whisper or OpenAI)

Separately from the dictation above, the composer has a quick voice button next to send that
records a clip and has this server transcribe it. Tap it to record, then:

- **✓ (insert)** — stop and put the transcript in the composer so you can edit it before sending.
- **↑ (send)** — stop and send the transcript straight away.
- **✕** — stop and throw the recording away.

While you talk, the browser cuts the recording at pauses into pieces of 4–15 seconds
and uploads each one as soon as it is cut (`POST /api/fork/voice/transcribe`). The server
transcribes them — with a local Whisper server, OpenAI, or both — one after another,
so when you tap ✓ or ↑ only the last piece is left to wait for (a couple of seconds,
however long you talked). The text so far goes along with each piece as Whisper's prompt
(`?context=`, last 400 characters), so sentences and capitalisation carry across the
cuts. If a piece fails for good, the text that was transcribed is inserted for you to
review instead of being sent. Browsers without Web Audio fall back to uploading one clip
at the end. Recordings stop on their own after 10 minutes. Inserting a transcript does
not focus the text box, so on a touch screen the on-screen keyboard stays down.

### Server setup

The server transcribes with a self-hosted Whisper server, OpenAI, or both.

**Local Whisper (free, audio stays on your machine).** Run any server with an
OpenAI-compatible `/v1/audio/transcriptions` endpoint, such as
[Speaches](https://speaches.ai), and point the server at it:

```sh
docker run -d --restart unless-stopped -p 127.0.0.1:8650:8000 \
  -e WHISPER__TTL=-1 -e WHISPER__CPU_THREADS=16 -e WHISPER__COMPUTE_TYPE=int8 \
  ghcr.io/speaches-ai/speaches:latest-cpu
curl -X POST http://127.0.0.1:8650/v1/models/Systran/faster-whisper-medium.en
export T3CODE_VOICE_TRANSCRIPTION_LOCAL_URL=http://127.0.0.1:8650
```

`T3CODE_VOICE_TRANSCRIPTION_LOCAL_MODEL` picks the model (default
`Systran/faster-whisper-medium.en`, which handles a 10-second clip in about
three seconds and a minute in about twelve on a modern CPU). Avoid the
`distil` models for dictation: they are faster but silently drop the end of
recordings longer than about 30 seconds.

**Vocabulary hint.** Whisper mishears names it has never seen ("tee three code"
for T3 Code). Set `T3CODE_VOICE_TRANSCRIPTION_PROMPT` to a short, comma-separated
list of the names and jargon you say often and the server passes it to the local
and OpenAI backends as Whisper's `prompt`. Whisper only reads roughly the last
220 tokens of it, so keep it to the terms that actually get mangled.

**OpenAI.** Without a local server, or when it fails, the server uses OpenAI.
It looks for the API key in, in order:

1. `<base-dir>/userdata/secrets/voice-transcription-openai-api-key.bin` — the
   key as plain text (mode `600`). Read on every request, so no restart is needed.
2. The `OPENAI_API_KEY` environment variable.

`T3CODE_VOICE_TRANSCRIPTION_MODEL` overrides the OpenAI model (default
`gpt-transcribe`). If OpenAI answers that the account's quota or spend limit is
used up, voice input says so; add credits or raise the limit in the OpenAI
dashboard.

### Browser requirements

Microphone access needs a secure context: `https://` with a certificate the
browser trusts, or `http://localhost`. The mic button is hidden in browsers
without `MediaRecorder` or `getUserMedia`. If the browser blocks the
microphone, allow it in that site's settings.

## Keyboard on demand (touch screens)

On a touch screen you mostly dictate on — a car display, say — turn on
**Settings → Features → Composer → Keyboard on demand**. Tapping the message box
then no longer raises the on-screen keyboard; a keyboard button next to the mic
does, and tapping it again (or anywhere outside the box) puts the keyboard away.
The setting is stored per device.
