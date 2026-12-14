# Voice input

Dictate into the composer, citation comments, diff/file annotations, PR comments, and desktop browser annotations. Transcripts land in your draft for review—nothing is sent to an agent until you submit.

## Send a voice recording

On web and desktop, right-click or long-press the composer mic and choose **Record audio**. The button changes to a waveform. Click it or use the composer voice shortcut to start recording. Select the checkmark to insert a playable clip at the cursor. You can type before and after it. When you send, the text keeps a reference to the clip in that spot, just like an image. The audio travels as a separate attachment. **Esc** cancels recording.

The clip stays on this device until you send or transcribe it. **… → Transcribe** replaces it with editable text and sends the audio to your chosen dictation destination, which may be a remote environment or cloud provider.

Sending a clip saves it as a thread attachment on the selected environment. T3 passes the audio directly to Codex. Other providers receive a WAV file through their regular attachment flow. Send or transcribe before reloading the app, since unsent recordings are temporary.

When a question accepts file attachments, you can record an answer with the same mic menu. The clip appears above the answer and uploads when you submit the answers. For live Codex questions, the agent receives a path to the WAV file. Choose **Transcribe** if you want the answer delivered as text.

The composer remembers your choice on this device. To switch back, right-click or long-press the waveform and choose **Dictate text**. Changing modes leaves the microphone off. The shortcut follows the selected mode in the composer and always dictates in other text fields.

## Choose where dictation audio goes

- **Web and desktop**: When T3 Code runs on the computer you are using (the desktop app, or a browser on `localhost`), the first dictation picks that computer, downloads its speech model once, and keeps your audio there. Anywhere else, dictation waits for you to choose a destination in **Settings → Voice → Transcribe with**, which is also where you change it:
  - **On this Mac (Apple Speech)** (macOS 26+ desktop): Transcribes locally on your Mac (silence filtering and filler removal unavailable; dictionary applies only with cleanup enabled).
  - **A connected environment**: Sends audio over your authenticated connection to transcribe locally on that host and discards the audio. Never silently fails over to another host.
  - **Cloud providers (OpenAI, Grok Voice Transcribe, OpenRouter, ElevenLabs)**: Configure an API key (or [secret reference](./secrets.md)) on an environment to forward recordings to that provider. For OpenRouter you can choose **Sign in with OpenRouter** instead of pasting a key. Dictation starts on a default OpenRouter model; each user can pick another from its live STT catalog in **Settings → Voice**, and T3 Code requests zero data retention.
- **Mobile (iOS and Android)**: Transcribes on-device by default (iOS 26+ or Android 12+ with compatible Google speech services; first use may download a speech model, then works offline). To transcribe on a paired environment or cloud provider instead, configure **Settings → Voice → Transcribe on**. Keep T3 Code open while dictating on Android.

## Where settings live

To turn off dictation on this device, open **Settings → Voice**. On web and desktop, choose **Off** under **Transcribe with**. On mobile, turn off **Enable dictation**. This removes the microphone and disables the dictation shortcut. Read aloud stays available.

**Settings → Voice** shows what most people change: **Transcribe with**, the model in use (with a **Download** button if it isn't on disk yet), **Language**, **Your dictionary**, and **Clean up transcripts**. Everything else is under **Advanced**: Microphone, Recognition, Models, the project dictionary, and cleanup options. Settings search opens **Advanced** for you.

## Set up a local transcription model

The **Model** line downloads the selected model. To pick another, open **Advanced → Models**, filter by language, download a model, and select **Use model** (reuses matching files from Handy or the Hugging Face cache, or link an existing file via **Use existing**—Core ML/ONNX/MLX builds aren't supported).

- **Advanced → Recognition**: Configure GPU/CPU (**Auto** falls back to CPU once on GPU error), idle unload timeout, and **Streaming transcription** (transcribes while you record so the text is ready sooner; turn it off if your machine falls behind).
- **Unload now** in **Advanced → Recognition** frees the loaded model from memory while the engine is idle. The model stays downloaded and selected. Hovering over or focusing the microphone, or returning to a mobile composer, can load it again before you record. Choose **Immediately** to skip automatic preloading.

## Dictate and shortcuts

- Press the microphone button or `mod+shift+d` to start (`Esc` discards; max recording length: **5 minutes**). Press the button or shortcut again to add the clip or transcript to your draft without sending.
- Configure tap vs. hold behavior in **Settings → Voice → Advanced → Voice shortcut** (**Auto**, **Hold**, or **Toggle**), or remap the chord in [Keybindings](./keybindings.md).
- Pressing **Send** while recording finishes the clip or dictation and submits automatically.

## Improve recognition and cleanup

- **Language & translation**: Pick a language or **Auto** (plus **Translate to English** where supported).
- **Personal & project dictionaries**: Add custom terms and common misspelling aliases in **Settings → Voice** (device-level) or scoped to a project/environment under **Advanced → Dictionary** (up to 100 combined entries; project entries take priority).
- **Silence filtering & filler removal**: Skip silence (on by default) and strip hesitation words.
- **Transcript cleanup** (off by default): Sends the finished transcript and surrounding draft text (never audio) to your [text generation model](./text-generation.md) (or a dedicated **Cleanup model**) to fix punctuation, numbers, and spoken self-corrections (optionally using a custom **Correction cue** like "scratch that"). Press **Skip** during cleanup to insert raw text.

## Microphones and testing

- **Microphone priority**: Rank built-in, wired, Bluetooth, and CarPlay (iOS) devices—T3 Code uses the first connected device in the list. On web and desktop the list is in **Settings → Voice → Advanced → Microphone**; on mobile it is in **Settings → Voice**.
- **Test**: Use **Test microphone** (local 10-second loopback, no transcription) to verify input, and **Test model** to preview raw transcription without cleanup.
- Browser recording requires **HTTPS** or `localhost`—for plain-HTTP remote servers, use the desktop app.
