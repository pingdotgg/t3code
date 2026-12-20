import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { createReadAloudController } from "@t3tools/client-runtime/read-aloud";
import {
  isVoiceModeThreadBusy,
  VoiceModeController,
  type VoiceModeControllerDependencies,
  type VoiceModeState,
  type VoiceModeThread,
} from "@t3tools/client-runtime/voice-mode";
import type { MessageId, ReadAloudSettings, ScopedThreadRef } from "@t3tools/contracts";

/** What Voice Mode shares with the rest of the app: the Read Aloud player and the thread. */
export type ThreadVoiceModePlatform = {
  readonly player: Pick<
    ReturnType<typeof createReadAloudController>,
    "getSnapshot" | "subscribe" | "start" | "stop"
  >;
  readonly readAloudSettings: () => ReadAloudSettings;
  readonly pauseMs?: () => number;
  readonly readThread: (thread: ScopedThreadRef) => VoiceModeThread | null;
  readonly readRequests: (thread: ScopedThreadRef) => {
    readonly approvals: ReadonlyArray<unknown>;
    readonly userInputs: ReadonlyArray<unknown>;
  } | null;
  readonly watchThread: VoiceModeControllerDependencies["watchThread"];
};

export type ThreadComposerVoiceMode = {
  readonly openMicrophone: VoiceModeControllerDependencies["openMicrophone"];
  /**
   * Raw audio sends a recording, not a transcript. `hasContent` is anything in the draft besides
   * `transcript`, which the dictation may have left there; that is the person's own.
   */
  readonly readComposer: (transcript: string) => {
    readonly rawAudio: boolean;
    readonly connected: boolean;
    readonly hasContent: boolean;
  };
  /**
   * Sends the draft through the composer only when it holds exactly `text`: the id of the message
   * the thread will show, null when it did not send, or undefined when that is unknown.
   */
  readonly submit: (text: string) => Promise<MessageId | null | undefined>;
  readonly onStateChange: (state: VoiceModeState) => void;
};

/** Voice Mode neither listens nor speaks from the background; the person resumes it on return. */
export function suspendForAppState(
  controller: Pick<VoiceModeController, "suspend">,
  appState: string,
): void {
  if (appState === "background" || appState === "inactive") controller.suspend("backgrounded");
}

/**
 * Voice Mode for one thread's composer: its dictation is the microphone, and its ordinary send
 * delivers the transcript the dictation left in the draft.
 */
export function createThreadVoiceMode(
  composer: ThreadComposerVoiceMode,
  {
    player,
    readAloudSettings,
    pauseMs,
    readThread,
    readRequests,
    watchThread,
  }: ThreadVoiceModePlatform,
): VoiceModeController {
  /** Something the microphone would hear is playing, or about to. */
  const playerBusy = () => {
    const { status } = player.getSnapshot();
    return status === "loading" || status === "playing";
  };
  return new VoiceModeController({
    readBlocker: (session, transcript = "") => {
      const current = composer.readComposer(transcript);
      if (current.rawAudio) return "unsupported";
      if (!current.connected) return "disconnected";
      // Sending while the agent waits on a request declines it.
      const requests = readRequests(session);
      if (requests?.approvals.length) return "approval-pending";
      if (requests?.userInputs.length) return "question-pending";
      if (current.hasContent) return "draft-in-use";
      if (playerBusy()) return "read-aloud-busy";
      const thread = readThread(session);
      return thread && isVoiceModeThreadBusy(thread) ? "thread-busy" : null;
    },
    openMicrophone: async (signal) => {
      const microphone = await composer.openMicrophone(signal);
      return {
        ...microphone,
        onInterrupted: (listener) => {
          const unsubscribe = microphone.onInterrupted(listener);
          if (playerBusy()) {
            listener("read-aloud-busy");
            return unsubscribe;
          }
          const unsubscribePlayer = player.subscribe(() => {
            if (playerBusy()) listener("read-aloud-busy");
          });
          return () => {
            unsubscribe();
            unsubscribePlayer();
          };
        },
      };
    },
    submit: async (_session, text) => {
      // A slash command would run locally, fork the thread or open a side chat instead.
      if (text.trimStart().startsWith("/")) return { kind: "blocked" };
      const messageId = await composer.submit(text);
      if (messageId) return { kind: "sent", messageId };
      return { kind: messageId === null ? "blocked" : "uncertain" };
    },
    watchThread,
    // The reply plays under the id its own Read aloud button uses. Its sentences are counted
    // without code, so code is skipped here too.
    speak: async (session, reply, signal) => {
      const settings = { ...readAloudSettings(), skipCodeBlocks: true };
      if (settings.provider === "off") throw new Error("Read aloud is off.");
      const id = `${scopedThreadKey(session)}:${reply.messageId}`;
      const stop = () => {
        if (player.getSnapshot().id === id) player.stop();
      };
      signal.addEventListener("abort", stop, { once: true });
      // Voice Mode never pauses its reading; a call, lost audio focus or the player bar did, and
      // listening again must wait for the person.
      const unsubscribe = player.subscribe(() => {
        const now = player.getSnapshot();
        if (now.id === id && now.status === "paused") player.stop();
      });
      let finished: boolean;
      try {
        finished = await (reply.from === undefined
          ? player.start(id, reply.text, settings)
          : player.start(id, reply.text, settings, reply.from, true));
      } finally {
        signal.removeEventListener("abort", stop);
        unsubscribe();
      }
      const after = player.getSnapshot();
      if (after.id === id && after.status === "error") throw new Error(after.error);
      return finished;
    },
    onStateChange: composer.onStateChange,
    ...(pauseMs ? { endOfSpeechMs: pauseMs } : {}),
  });
}
