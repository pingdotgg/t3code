import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import type {
  VoiceModeInterruption,
  VoiceModeMicrophone,
  VoiceModeTranscript,
} from "@t3tools/client-runtime/voice-mode";

import type { VoiceInputSession } from "../voice-input/voiceInputSession";

/**
 * The app's one dictation, recording into draft `ownerKey`, as Voice Mode's microphone. The
 * composer keeps that draft empty and locked while Voice Mode listens, so once dictation commits
 * the transcript, the draft holds exactly it.
 */
export async function openVoiceModeMicrophone(
  session: VoiceInputSession,
  draft: {
    readonly ownerKey: string;
    readonly start: () => Promise<void>;
    readonly readDraft: () => string;
  },
  signal: AbortSignal,
): Promise<VoiceModeMicrophone> {
  if (signal.aborted || voiceInputBlocksSubmission(session.controller.currentState))
    throw new Error("Voice input unavailable.");
  const cancel = () => session.cancel(draft.ownerKey);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await draft.start();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  if (signal.aborted) throw new Error("Voice input cancelled.");
  const owned = () => session.ownerKey === draft.ownerKey;
  const started = session.controller.currentState;
  if (!owned() || started.phase !== "recording") {
    // Voice Mode reports why it could not listen, so the dictation's own note would repeat it.
    if (owned() && started.phase !== "idle") session.cancel(draft.ownerKey);
    throw owned() && started.errorCode === "microphone-blocked"
      ? Object.assign(new Error(started.error ?? ""), { name: "NotAllowedError" })
      : new Error(started.error ?? "Voice input did not start.");
  }
  const interrupted = new Set<(reason: VoiceModeInterruption) => void>();
  const transcripts = new Set<(transcript: VoiceModeTranscript) => void>();
  const interrupt = (reason: VoiceModeInterruption) => {
    for (const listener of interrupted) listener(reason);
  };
  const emit = (transcript: VoiceModeTranscript) => {
    for (const listener of transcripts) listener(transcript);
  };
  let finishing = false;
  let samples = 0;
  // Native capture can silently switch to the phone mic. Check the input about twice a second.
  const inputLost = () => {
    if (session.hasSelectedInput()) return false;
    interrupt("microphone-disconnected");
    return true;
  };
  const unsubscribe = session.subscribe(() => {
    const state = session.controller.currentState;
    if (owned()) {
      if (state.phase === "recording" || (finishing && voiceInputBlocksSubmission(state))) return;
      if (finishing && state.errorCode === "no-speech") return emit({ text: "", final: true });
      // The queued send delivers the transcript right after this.
      if (finishing && state.phase === "idle") return;
    }
    interrupt(
      owned() &&
        state.phase === "error" &&
        (finishing || state.errorCode === "transcription-failed")
        ? "transcription-failed"
        : "microphone-disconnected",
    );
  });
  return {
    release: () => {
      unsubscribe();
      if (owned() && session.controller.currentState.phase !== "idle")
        session.cancel(draft.ownerKey);
    },
    onInterrupted: (listener) => {
      interrupted.add(listener);
      return () => interrupted.delete(listener);
    },
    onTranscript: (listener) => {
      transcripts.add(listener);
      return () => transcripts.delete(listener);
    },
    onLevel: (listener) =>
      session.subscribeLevel((level) => {
        if (++samples % 6 === 0 && inputLost()) return;
        listener(level);
      }),
    finish: () => {
      if (inputLost()) return;
      finishing = true;
      const queued = session.queueSend(draft.ownerKey, () =>
        emit({ text: draft.readDraft(), final: true }),
      );
      if (!queued) interrupt("microphone-disconnected");
    },
  };
}
