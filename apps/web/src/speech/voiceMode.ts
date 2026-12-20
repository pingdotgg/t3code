import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { MessageId, ReadAloudSettings, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  isVoiceModeThreadBusy,
  VoiceModeController,
  type VoiceModeControllerDependencies,
  type VoiceModeState,
  type VoiceModeThread,
} from "@t3tools/client-runtime/voice-mode";

import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";
import { readAloudController } from "./readAloud";

/** What Voice Mode shares with the rest of the app: the Read Aloud player and the thread. */
type VoiceModePlatform = {
  readonly player: Pick<typeof readAloudController, "getSnapshot" | "subscribe" | "start" | "stop">;
  readonly readAloudSettings: () => ReadAloudSettings;
  readonly pauseMs?: () => number;
  readonly readThread: (thread: ScopedThreadRef) => VoiceModeThread | null;
  readonly watchThread: VoiceModeControllerDependencies["watchThread"];
};

const appPlatform: VoiceModePlatform = {
  player: readAloudController,
  readAloudSettings: () => getClientSettings().readAloud,
  pauseMs: () => getClientSettings().voiceModePauseMs,
  readThread: (thread) =>
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(thread))?.projection ?? null,
  // The live thread, not the quiet one: the reply is read while its text streams.
  watchThread: (session, listener) =>
    appAtomRegistry.subscribe(
      environmentThreadDetails.threadAtom(session),
      (thread) => {
        if (thread) listener(thread.projection);
      },
      { immediate: true },
    ),
};

type ComposerVoiceModeInput = {
  readonly openMicrophone: VoiceModeControllerDependencies["openMicrophone"];
  /**
   * Raw audio sends a recording, not a transcript. `hasContent` is anything in the draft besides
   * `transcript`, which the dictation may have left there; that is the person's own.
   */
  readonly readComposer: (transcript: string) => {
    readonly rawAudio: boolean;
    readonly hasContent: boolean;
    readonly approvalPending: boolean;
  };
  /**
   * Sends the draft through the composer only when it holds exactly `text`: null when it did not
   * send, else the id of the message the thread accepted, or undefined when that is unknown.
   */
  readonly submit: (text: string) => Promise<MessageId | undefined | void> | null;
};

/**
 * Voice Mode for one composer: its dictation is the microphone, and its ordinary send delivers
 * the transcript the dictation left in the draft.
 */
export function createComposerVoiceMode(
  composer: ComposerVoiceModeInput & {
    readonly onStateChange: (state: VoiceModeState) => void;
  },
  { player, readAloudSettings, pauseMs, readThread, watchThread }: VoiceModePlatform = appPlatform,
) {
  /** Something the microphone would hear is playing, or about to. */
  const playerBusy = () => {
    const { status } = player.getSnapshot();
    return status === "loading" || status === "playing";
  };
  return new VoiceModeController({
    readBlocker: (session, transcript = "") => {
      const current = composer.readComposer(transcript);
      if (current.rawAudio) return "unsupported";
      if (current.approvalPending) return "approval-pending";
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
      const sending = composer.submit(text);
      if (!sending) return { kind: "blocked" };
      const messageId = await sending;
      return messageId ? { kind: "sent", messageId } : { kind: "uncertain" };
    },
    watchThread,
    // The reply plays under the id its own Read Aloud button uses. Its sentences are counted
    // without code, so code is skipped here too.
    speak: async (session, reply, signal) => {
      const settings = { ...readAloudSettings(), skipCodeBlocks: true };
      if (settings.provider === "off") throw new Error("Read aloud is off.");
      const id = `${scopedThreadKey(session)}:${reply.messageId}`;
      const stop = () => {
        if (player.getSnapshot().id === id) player.stop();
      };
      signal.addEventListener("abort", stop, { once: true });
      let finished: boolean;
      try {
        finished = await (reply.from === undefined
          ? player.start(id, reply.text, settings)
          : player.start(id, reply.text, settings, reply.from, true));
      } finally {
        signal.removeEventListener("abort", stop);
      }
      const after = player.getSnapshot();
      if (after.id === id && after.status === "error") throw new Error(after.error);
      return finished;
    },
    onStateChange: composer.onStateChange,
    ...(pauseMs ? { endOfSpeechMs: pauseMs } : {}),
  });
}

export type ComposerVoiceMode = {
  readonly controller: VoiceModeController;
  readonly subscribe: (listener: () => void) => () => void;
};

/** Re-renders when `select` of the state changes; states are replaced, never mutated. */
export function useVoiceModeState<T>(
  voiceMode: ComposerVoiceMode,
  select: (state: VoiceModeState) => T,
): T {
  return useSyncExternalStore(voiceMode.subscribe, () => select(voiceMode.controller.state));
}

/** `composer`'s callbacks must be stable; the session ends when the composer leaves its thread. */
export function useComposerVoiceMode(
  threadRef: ScopedThreadRef,
  composer: ComposerVoiceModeInput,
): ComposerVoiceMode {
  const [voiceMode] = useState(() => {
    const listeners = new Set<() => void>();
    const controller = createComposerVoiceMode({
      openMicrophone: composer.openMicrophone,
      readComposer: composer.readComposer,
      submit: composer.submit,
      onStateChange: () => {
        for (const listener of listeners) listener();
      },
    });
    return {
      controller,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  });
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the microphone and playback when the composer shows another thread
  useEffect(() => {
    voiceMode.controller.targetChanged({ environmentId, threadId });
  }, [voiceMode, environmentId, threadId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the microphone and playback when the composer unmounts
  useEffect(() => () => voiceMode.controller.end(), [voiceMode]);
  return voiceMode;
}
