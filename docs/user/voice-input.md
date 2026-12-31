# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Voice mode

Talk with a thread's agent hands-free on web and desktop. Press the voice mode button beside the microphone or choose **Start voice mode** in the command palette. To use a shortcut, bind **Composer: Start or End Voice Mode** in [Keybindings](./keybindings.md).

Your message is sent after about a second of quiet, with your usual transcription settings. When the agent finishes, its reply is read aloud with your [read aloud](./composer.md#read-replies-aloud) voice, or the system voice if read aloud is off. Then voice mode listens again. Press Escape to stop a reading.

Voice mode waits while the agent needs an approval or an answer. After a failed or stopped turn, press **Resume**. It ends when you open another thread, close the tab, press Escape while it listens or stay quiet for 2 minutes. The microphone is closed during a reading, so speaking doesn't interrupt it.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
