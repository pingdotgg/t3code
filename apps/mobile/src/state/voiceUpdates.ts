import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import {
  createVoiceUpdatesEnvironmentAtoms,
  setVoiceThreadStateOverride,
  subscribeVoiceThreadStates,
  voiceThreadStateOverride,
} from "@t3tools/client-runtime/voice-updates";
import type { EnvironmentId, ThreadId, VoiceThreadState } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomCommand } from "./use-atom-command";

export const voiceUpdatesEnvironment = createVoiceUpdatesEnvironmentAtoms(connectionAtomRuntime);

const NO_ENVIRONMENT = "" as EnvironmentId;
const NO_QUERY = Atom.make(AsyncResult.initial<{ readonly state: VoiceThreadState }, never>(false));

/**
 * This chat's voice state: what the server last pushed, else what a read returned. `null` until
 * either has arrived, so a toggle never shows a guess.
 */
export function useVoiceThreadState(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): VoiceThreadState | null {
  const override = useSyncExternalStore(subscribeVoiceThreadStates, () =>
    threadId === null ? undefined : voiceThreadStateOverride(environmentId, threadId),
  );
  const query = useAtomValue(
    threadId === null
      ? NO_QUERY
      : voiceUpdatesEnvironment.threadState({ environmentId, input: { threadId } }),
  );
  if (threadId === null) return null;
  return override ?? (AsyncResult.isSuccess(query) ? query.value.state : null);
}

/** Whether this session may change the chat's voice state, as the server will decide too. */
export function useCanSetVoiceThreadState(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    voiceUpdatesEnvironment.setThreadState.permissionAtom(environmentId ?? NO_ENVIRONMENT),
  );
}

/** Turns a chat's voice updates on or off; turning on also clears an earlier "Not now". */
export function useSetVoiceThreadState() {
  const set = useAtomCommand(voiceUpdatesEnvironment.setThreadState, "set voice updates");
  return async (environmentId: EnvironmentId, threadId: ThreadId, state: "on" | "off") => {
    const result = await set({ environmentId, input: { threadId, state } });
    if (result._tag === "Success") setVoiceThreadStateOverride(environmentId, threadId, state);
    return result;
  };
}
