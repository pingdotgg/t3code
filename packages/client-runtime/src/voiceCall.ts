// oxlint-disable effecttsgo/global-timers -- Client voice call timers run outside an Effect runtime.
import { mSource, msg } from "gt-i18n";

export type VoiceCallStatus =
  | "idle"
  | "connecting"
  | "listening"
  | "finalizing"
  | "thinking"
  | "speaking"
  | "muted"
  | "error";

export type VoiceCallSnapshot = {
  readonly active: boolean;
  readonly threadKey: string | null;
  readonly status: VoiceCallStatus;
  readonly muted: boolean;
  readonly transcriptPreview: string;
  readonly level: number;
  readonly error: string | null;
};

export type VoiceCallMessage = {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly streaming?: boolean | undefined;
};

export type VoiceCallThreadSnapshot = {
  readonly threadKey: string | null;
  readonly messages: ReadonlyArray<VoiceCallMessage>;
  readonly phase: string;
  readonly runtimeStatus: string | null;
  readonly latestRunStatus: string | null;
};

export type VoiceCallAvailability =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export type VoiceCallSttCallbacks = {
  readonly onListening: () => void;
  readonly onLevel: (level: number) => void;
  readonly onPartial: (text: string) => void;
  readonly onFinal: (text: string) => void;
  readonly onError: (error: string) => void;
};

export type VoiceCallSttAdapter = {
  readonly checkAvailability: () => Promise<VoiceCallAvailability>;
  readonly startListening: (callbacks: VoiceCallSttCallbacks) => Promise<void>;
  readonly stopListening: () => Promise<void>;
  readonly cancelListening: () => void;
};

export type VoiceCallTtsCallbacks = {
  readonly onEnded: () => void;
  readonly onError: (error: string) => void;
};

export type VoiceCallTtsAdapter = {
  readonly checkAvailability: () => Promise<VoiceCallAvailability>;
  readonly primeAudio?: (() => void) | undefined;
  readonly speak: (id: string, text: string, callbacks: VoiceCallTtsCallbacks) => Promise<void>;
  readonly stop: () => void;
};

export type VoiceCallBargeInMonitor = {
  readonly start: (onSpeechDetected: () => void) => () => void;
};

export type VoiceCallThreadAdapter = {
  readonly sendText: (text: string) => boolean;
  readonly interrupt: () => void;
};

export type VoiceCallTimingOptions = {
  readonly silenceAutoSendMs?: number | undefined;
  readonly minUtteranceMs?: number | undefined;
  readonly speechLevelThreshold?: number | undefined;
  readonly vadCheckIntervalMs?: number | undefined;
  readonly resumeListeningDelayMs?: number | undefined;
  readonly settleSpeakDelayMs?: number | undefined;
  readonly now?: (() => number) | undefined;
};

export type VoiceCallControllerDependencies = {
  readonly stt: VoiceCallSttAdapter;
  readonly tts: VoiceCallTtsAdapter;
  readonly thread: VoiceCallThreadAdapter;
  readonly bargeInMonitor?: VoiceCallBargeInMonitor | undefined;
  readonly timing?: VoiceCallTimingOptions | undefined;
};

export const INITIAL_VOICE_CALL_SNAPSHOT: VoiceCallSnapshot = {
  active: false,
  threadKey: null,
  status: "idle",
  muted: false,
  transcriptPreview: "",
  level: 0,
  error: null,
};

const DEFAULT_SILENCE_AUTO_SEND_MS = 1_500;
const DEFAULT_MIN_UTTERANCE_MS = 800;
const DEFAULT_SPEECH_LEVEL_THRESHOLD = 0.08;
const DEFAULT_VAD_CHECK_INTERVAL_MS = 150;
const DEFAULT_RESUME_LISTENING_DELAY_MS = 280;
const DEFAULT_SETTLE_SPEAK_DELAY_MS = 1_200;

function isActivelyGenerating(thread: VoiceCallThreadSnapshot): boolean {
  const runtime = thread.runtimeStatus;
  if (
    runtime === "running" ||
    runtime === "starting" ||
    runtime === "preparing" ||
    runtime === "queued"
  ) {
    return true;
  }
  return runtime === null && (thread.phase === "running" || thread.phase === "connecting");
}

function isRunFinished(status: string | null): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

/**
 * Coordinates a hands-free voice conversation on a single thread:
 * listen -> silence auto-send -> normal thread message -> read reply aloud -> resume listening,
 * with tap or voice barge-in, mute, hang-up, and automatic hang-up on thread switch.
 */
export function createVoiceCallController(deps: VoiceCallControllerDependencies) {
  const silenceAutoSendMs = deps.timing?.silenceAutoSendMs ?? DEFAULT_SILENCE_AUTO_SEND_MS;
  const minUtteranceMs = deps.timing?.minUtteranceMs ?? DEFAULT_MIN_UTTERANCE_MS;
  const speechLevelThreshold = deps.timing?.speechLevelThreshold ?? DEFAULT_SPEECH_LEVEL_THRESHOLD;
  const vadCheckIntervalMs = deps.timing?.vadCheckIntervalMs ?? DEFAULT_VAD_CHECK_INTERVAL_MS;
  const resumeListeningDelayMs =
    deps.timing?.resumeListeningDelayMs ?? DEFAULT_RESUME_LISTENING_DELAY_MS;
  const settleSpeakDelayMs = deps.timing?.settleSpeakDelayMs ?? DEFAULT_SETTLE_SPEAK_DELAY_MS;
  const now = deps.timing?.now ?? Date.now;

  let snapshot: VoiceCallSnapshot = INITIAL_VOICE_CALL_SNAPSHOT;
  let threadState: VoiceCallThreadSnapshot = {
    threadKey: null,
    messages: [],
    phase: "ready",
    runtimeStatus: null,
    latestRunStatus: null,
  };

  const listeners = new Set<() => void>();
  let generation = 0;
  let vadTimer: ReturnType<typeof setInterval> | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let settleSpeakTimer: ReturnType<typeof setTimeout> | null = null;
  let stopBargeInMonitor: (() => void) | null = null;

  let listeningStartedAt = 0;
  let lastSpeechAt = 0;
  let heardSpeech = false;
  let latestPartial = "";
  let finalizingTurn = false;
  let waitingForReply = false;
  let seenAssistantIds = new Set<string>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const update = (patch: Partial<VoiceCallSnapshot>) => {
    const next: VoiceCallSnapshot = { ...snapshot, ...patch };
    if (
      next.active === snapshot.active &&
      next.threadKey === snapshot.threadKey &&
      next.status === snapshot.status &&
      next.muted === snapshot.muted &&
      next.transcriptPreview === snapshot.transcriptPreview &&
      next.level === snapshot.level &&
      next.error === snapshot.error
    ) {
      return;
    }
    snapshot = next;
    emit();
  };

  const clearTimers = () => {
    if (vadTimer !== null) {
      clearInterval(vadTimer);
      vadTimer = null;
    }
    if (restartTimer !== null) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (settleSpeakTimer !== null) {
      clearTimeout(settleSpeakTimer);
      settleSpeakTimer = null;
    }
  };

  const stopBargeIn = () => {
    if (stopBargeInMonitor !== null) {
      const cleanup = stopBargeInMonitor;
      stopBargeInMonitor = null;
      cleanup();
    }
  };

  const snapshotSeenAssistantIds = () => {
    const next = new Set<string>();
    for (const message of threadState.messages) {
      if (message.role === "assistant" && message.id) next.add(message.id);
    }
    seenAssistantIds = next;
  };

  const scheduleResumeListening = (expectedGeneration: number) => {
    if (restartTimer !== null) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (generation !== expectedGeneration || !snapshot.active || snapshot.muted) return;
      void startListening();
    }, resumeListeningDelayMs);
  };

  const finishListening = async () => {
    if (!snapshot.active || snapshot.status !== "listening" || finalizingTurn) return;
    finalizingTurn = true;
    if (vadTimer !== null) {
      clearInterval(vadTimer);
      vadTimer = null;
    }
    const turnGeneration = generation;
    update({ status: "finalizing", level: 0 });
    try {
      await deps.stt.stopListening();
    } catch (error) {
      if (generation !== turnGeneration) return;
      finalizingTurn = false;
      deps.stt.cancelListening();
      if (snapshot.active) {
        update({
          status: "error",
          level: 0,
          error:
            error instanceof Error
              ? error.message
              : mSource(msg("Failed to finalize speech recognition.")),
        });
      }
    }
  };

  const startListening = async () => {
    if (!snapshot.active || snapshot.muted) return;
    const turnGeneration = ++generation;
    clearTimers();
    stopBargeIn();
    deps.stt.cancelListening();
    deps.tts.stop();

    listeningStartedAt = 0;
    lastSpeechAt = 0;
    heardSpeech = false;
    latestPartial = "";
    finalizingTurn = false;
    update({ status: "connecting", transcriptPreview: "", level: 0, error: null });

    try {
      await deps.stt.startListening({
        onListening: () => {
          if (generation !== turnGeneration || !snapshot.active || snapshot.muted) return;
          listeningStartedAt = now();
          update({ status: "listening", transcriptPreview: "", error: null });
          if (vadTimer !== null) clearInterval(vadTimer);
          vadTimer = setInterval(() => {
            if (
              generation !== turnGeneration ||
              !snapshot.active ||
              snapshot.muted ||
              finalizingTurn
            ) {
              return;
            }
            const current = now();
            if (
              heardSpeech &&
              lastSpeechAt > 0 &&
              current - lastSpeechAt >= silenceAutoSendMs &&
              current - listeningStartedAt >= minUtteranceMs
            ) {
              void finishListening();
            }
          }, vadCheckIntervalMs);
        },
        onLevel: (level) => {
          if (generation !== turnGeneration || !snapshot.active || finalizingTurn) return;
          const clamped = Math.max(0, Math.min(1, level));
          if (clamped >= speechLevelThreshold) {
            heardSpeech = true;
            lastSpeechAt = now();
          }
          update({ level: clamped });
        },
        onPartial: (text) => {
          if (generation !== turnGeneration || !snapshot.active || finalizingTurn) return;
          const trimmed = text.trim();
          if (trimmed.length > 0 && trimmed !== latestPartial.trim()) {
            heardSpeech = true;
            lastSpeechAt = now();
          }
          latestPartial = text;
          update({ transcriptPreview: text });
        },
        onFinal: (text) => {
          if (generation !== turnGeneration) return;
          if (vadTimer !== null) {
            clearInterval(vadTimer);
            vadTimer = null;
          }
          finalizingTurn = false;
          if (!snapshot.active) return;

          const trimmed = text.trim();
          if (!trimmed) {
            update({ transcriptPreview: "", level: 0 });
            if (!snapshot.muted) {
              scheduleResumeListening(turnGeneration);
            } else {
              update({ status: "muted" });
            }
            return;
          }

          snapshotSeenAssistantIds();
          waitingForReply = true;
          update({ status: "thinking", transcriptPreview: "", level: 0, error: null });
          const sent = deps.thread.sendText(trimmed);
          if (!sent) {
            waitingForReply = false;
            update({
              status: "error",
              error: mSource(msg("Could not submit voice turn to thread.")),
            });
          }
        },
        onError: (error) => {
          if (generation !== turnGeneration) return;
          clearTimers();
          finalizingTurn = false;
          if (snapshot.active) {
            update({
              active: false,
              threadKey: null,
              status: "error",
              muted: false,
              level: 0,
              transcriptPreview: "",
              error,
            });
          }
        },
      });
    } catch (error) {
      if (generation !== turnGeneration) return;
      clearTimers();
      finalizingTurn = false;
      if (snapshot.active) {
        update({
          active: false,
          threadKey: null,
          status: "error",
          muted: false,
          level: 0,
          transcriptPreview: "",
          error:
            error instanceof Error ? error.message : mSource(msg("Could not start voice input.")),
        });
      }
    }
  };

  const startBargeInIfUnmuted = (speakGeneration: number) => {
    stopBargeIn();
    if (!deps.bargeInMonitor || snapshot.muted || !snapshot.active) return;
    stopBargeInMonitor = deps.bargeInMonitor.start(() => {
      if (generation !== speakGeneration || !snapshot.active || snapshot.muted) return;
      if (snapshot.status === "speaking") bargeIn();
    });
  };

  const speakAssistantReply = async (message: VoiceCallMessage) => {
    if (!snapshot.active) return;
    const speakGeneration = ++generation;
    clearTimers();
    stopBargeIn();
    deps.stt.cancelListening();
    deps.tts.stop();

    const speakId = `voice-call:${snapshot.threadKey ?? "thread"}:${message.id}`;
    update({ status: "speaking", transcriptPreview: "", level: 0, error: null });
    startBargeInIfUnmuted(speakGeneration);

    try {
      await deps.tts.speak(speakId, message.text, {
        onEnded: () => {
          if (generation !== speakGeneration) return;
          stopBargeIn();
          if (!snapshot.active) return;
          if (snapshot.muted) {
            update({ status: "muted" });
          } else {
            scheduleResumeListening(speakGeneration);
          }
        },
        onError: (error) => {
          if (generation !== speakGeneration) return;
          stopBargeIn();
          if (snapshot.active) {
            update({ status: "error", error });
          }
        },
      });
    } catch (error) {
      if (generation !== speakGeneration) return;
      stopBargeIn();
      if (snapshot.active) {
        update({
          status: "error",
          error:
            error instanceof Error ? error.message : mSource(msg("Could not read response aloud.")),
        });
      }
    }
  };

  const checkForNewAssistantReply = () => {
    if (!snapshot.active) return;
    if (
      snapshot.threadKey !== null &&
      threadState.threadKey !== null &&
      snapshot.threadKey !== threadState.threadKey
    ) {
      // A draft thread becomes a real thread key after the first voice turn is submitted.
      if (waitingForReply && snapshot.threadKey.startsWith("draft:")) {
        update({ threadKey: threadState.threadKey });
      } else {
        hangUp();
        return;
      }
    }

    if (!waitingForReply) return;

    const unseenCompleted: VoiceCallMessage[] = [];
    let hasUnseenStreaming = false;
    for (const message of threadState.messages) {
      if (message.role !== "assistant" || !message.id || seenAssistantIds.has(message.id)) continue;
      if (message.streaming) {
        hasUnseenStreaming = true;
      } else if (message.text.trim().length > 0) {
        unseenCompleted.push(message);
      }
    }

    if (hasUnseenStreaming) {
      if (settleSpeakTimer !== null) {
        clearTimeout(settleSpeakTimer);
        settleSpeakTimer = null;
      }
      return;
    }

    if (unseenCompleted.length === 0) return;

    const triggerSpeak = () => {
      if (!snapshot.active || !waitingForReply) return;
      if (settleSpeakTimer !== null) {
        clearTimeout(settleSpeakTimer);
        settleSpeakTimer = null;
      }
      const ready = threadState.messages.filter(
        (message) =>
          message.role === "assistant" &&
          Boolean(message.id) &&
          !seenAssistantIds.has(message.id) &&
          !message.streaming &&
          message.text.trim().length > 0,
      );
      const latest = ready.at(-1);
      if (!latest) return;
      waitingForReply = false;
      snapshotSeenAssistantIds();
      void speakAssistantReply(latest);
    };

    if (!isActivelyGenerating(threadState) || isRunFinished(threadState.latestRunStatus)) {
      triggerSpeak();
      return;
    }

    if (settleSpeakTimer === null) {
      settleSpeakTimer = setTimeout(() => {
        settleSpeakTimer = null;
        triggerSpeak();
      }, settleSpeakDelayMs);
    }
  };

  const startCall = async () => {
    if (snapshot.active) return;
    const startGeneration = ++generation;
    deps.tts.primeAudio?.();
    update({
      active: true,
      threadKey: threadState.threadKey,
      status: "connecting",
      muted: false,
      transcriptPreview: "",
      level: 0,
      error: null,
    });

    try {
      const [sttStatus, ttsStatus] = await Promise.all([
        deps.stt.checkAvailability(),
        deps.tts.checkAvailability(),
      ]);
      if (generation !== startGeneration || !snapshot.active) return;

      if (!sttStatus.ok) {
        update({
          active: false,
          threadKey: null,
          status: "error",
          error: sttStatus.error,
        });
        return;
      }
      if (!ttsStatus.ok) {
        update({
          active: false,
          threadKey: null,
          status: "error",
          error: ttsStatus.error,
        });
        return;
      }
    } catch (error) {
      if (generation !== startGeneration) return;
      update({
        active: false,
        threadKey: null,
        status: "error",
        error:
          error instanceof Error ? error.message : mSource(msg("Voice services are unavailable.")),
      });
      return;
    }

    snapshotSeenAssistantIds();
    waitingForReply = false;
    void startListening();
  };

  const hangUp = () => {
    generation++;
    waitingForReply = false;
    finalizingTurn = false;
    clearTimers();
    stopBargeIn();
    deps.stt.cancelListening();
    deps.tts.stop();
    update(INITIAL_VOICE_CALL_SNAPSHOT);
  };

  const toggleMute = () => {
    if (!snapshot.active) return;
    const nextMuted = !snapshot.muted;
    if (nextMuted) {
      if (vadTimer !== null) {
        clearInterval(vadTimer);
        vadTimer = null;
      }
      if (restartTimer !== null) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      stopBargeIn();
      if (
        snapshot.status === "connecting" ||
        snapshot.status === "listening" ||
        snapshot.status === "finalizing"
      ) {
        generation++;
        finalizingTurn = false;
        deps.stt.cancelListening();
      }
      update({
        muted: true,
        status:
          snapshot.status === "speaking" || snapshot.status === "thinking"
            ? snapshot.status
            : "muted",
        transcriptPreview: "",
        level: 0,
      });
    } else {
      update({ muted: false });
      if (snapshot.status === "muted" || snapshot.status === "error") {
        void startListening();
      } else if (snapshot.status === "speaking") {
        startBargeInIfUnmuted(generation);
      }
    }
  };

  const bargeIn = () => {
    if (!snapshot.active) return;
    if (snapshot.status === "speaking") {
      stopBargeIn();
      deps.tts.stop();
      update({ muted: false });
      void startListening();
    } else if (snapshot.status === "thinking") {
      waitingForReply = false;
      if (settleSpeakTimer !== null) {
        clearTimeout(settleSpeakTimer);
        settleSpeakTimer = null;
      }
      deps.thread.interrupt();
      update({ muted: false });
      void startListening();
    }
  };

  const sendNow = () => {
    if (snapshot.active && snapshot.status === "listening") {
      void finishListening();
    }
  };

  const dismissError = () => {
    if (!snapshot.active) {
      update({ status: "idle", error: null });
    } else {
      update({ error: null });
    }
  };

  const syncThread = (next: VoiceCallThreadSnapshot) => {
    threadState = next;
    if (!snapshot.active) return;
    checkForNewAssistantReply();
  };

  const toggleCall = () => {
    if (snapshot.active) hangUp();
    else void startCall();
  };

  const dispose = () => {
    hangUp();
    listeners.clear();
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    syncThread,
    startCall,
    toggleCall,
    hangUp,
    toggleMute,
    bargeIn,
    sendNow,
    dismissError,
    dispose,
  };
}

export type VoiceCallController = ReturnType<typeof createVoiceCallController>;
