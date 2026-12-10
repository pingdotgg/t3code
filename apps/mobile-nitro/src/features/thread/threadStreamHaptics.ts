// @effect-diagnostics globalDate:off - The tracker runs in an atom subscription, outside an Effect runtime.
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { preferencesAtom, preferencesLoadedAtom } from "../../state/preferences.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { shouldTickStreamHaptic, type StreamingMessageMark } from "./threadStreamHaptics.logic.ts";

export { shouldTickStreamHaptic, type StreamingMessageMark };

function latestStreamingAssistantMessage(
  thread: EnvironmentThread | null,
): StreamingMessageMark | null {
  const messages = thread?.projection.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant" && message.streaming) {
      return { id: message.id, textLength: message.text.length };
    }
  }
  return null;
}

const streamHapticsFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    // The first snapshot only seeds the mark: opening a thread mid-stream is silent.
    let seeded = false;
    let previous: StreamingMessageMark | null = null;
    let lastTickAt = 0;
    let loaded = false;
    let enabled = false;
    get.subscribe(
      preferencesLoadedAtom,
      (value) => {
        loaded = value;
      },
      { immediate: true },
    );
    get.subscribe(
      preferencesAtom,
      (preferences) => {
        enabled = preferences.streamingHapticsEnabled;
      },
      { immediate: true },
    );
    get.subscribe(
      environmentThreadDetails.threadAtom(ref),
      (thread) => {
        const latest = latestStreamingAssistantMessage(thread);
        const now = Date.now();
        const tick =
          seeded &&
          shouldTickStreamHaptic({
            enabled: loaded && enabled,
            previous,
            latest,
            lastTickAt,
            now,
          });
        seeded = true;
        previous = latest;
        if (!tick) return;
        lastTickAt = now;
        impactHaptic();
      },
      { immediate: true },
    );
  }).pipe(Atom.withLabel(`nitro:thread-stream-haptics:${key}`));
});

const noStreamHaptics = Atom.make<void>(undefined).pipe(
  Atom.withLabel("nitro:thread-stream-haptics:none"),
);

/** Mount while the thread is on screen to tick haptics as its reply streams. */
export function threadStreamHaptics(ref: ScopedThreadRef | null): Atom.Atom<void> {
  return ref === null ? noStreamHaptics : streamHapticsFamily(threadKey(ref));
}
