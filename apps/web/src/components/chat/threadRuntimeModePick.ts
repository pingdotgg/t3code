import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RuntimeMode, ScopedThreadRef } from "@t3tools/contracts";

import { useComposerDraftStore } from "../../composerDraftStore";

const latestPickByThreadKey = new Map<string, Promise<void>>();

/**
 * Sends a thread's permission pick after the picks before it, so the last pick is the mode the
 * thread ends on. The cached thread cannot stand in for that order: it lags picks still in flight.
 */
export function sendThreadRuntimeModePick(input: {
  readonly target: ScopedThreadRef;
  readonly mode: RuntimeMode;
  readonly send: () => Promise<AtomCommandResult<unknown, unknown>>;
  readonly onFailure: (error: unknown) => void;
}): Promise<void> {
  const threadKey = scopedThreadKey(input.target);
  const pick: Promise<void> = (latestPickByThreadKey.get(threadKey) ?? Promise.resolve()).then(
    async () => {
      const result = await input.send();
      const latest = latestPickByThreadKey.get(threadKey) === pick;
      if (latest) latestPickByThreadKey.delete(threadKey);
      if (isAtomCommandInterrupted(result)) return;
      // The thread's own mode shows once the last pick is settled, whether it was taken or not.
      const store = useComposerDraftStore.getState();
      if (latest && store.draftsByThreadKey[threadKey]?.runtimeMode === input.mode) {
        store.setRuntimeMode(input.target, null);
      }
      if (result._tag === "Failure") input.onFailure(squashAtomCommandFailure(result));
    },
  );
  latestPickByThreadKey.set(threadKey, pick);
  return pick;
}
