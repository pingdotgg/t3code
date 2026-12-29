import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";

import { watchAttachmentLoad } from "../../state/slowAttachmentLoads";

type HeldSend = { readonly followUp?: ActiveTurnComposerAction };
type PasteState = {
  readonly pendingImages: number;
  readonly pendingText: number;
  readonly released: HeldSend | null;
};

type NativeBatch = { readonly count: number; missing: number; readonly endWatch: () => void };

// Each native callback and asynchronous completion keeps the queue of its original draft.
function createPasteQueue(draftKey: string) {
  let pending = 0;
  let pendingImages = 0;
  let pendingText = 0;
  // iOS names each paste it is still loading, so one the user stopped waiting for stays out of
  // the count that a later paste holds the send with.
  const nativeBatches = new Map<number, NativeBatch>();
  let failed = false;
  let failures = 0;
  let held: HeldSend | null = null;
  let snapshot: PasteState = { pendingImages, pendingText, released: null };
  const listeners = new Set<() => void>();
  const update = () => {
    snapshot = { pendingImages, pendingText, released: pending ? null : held };
    for (const notify of listeners) notify();
  };
  const begin = (count: number) => {
    if (!pending) failed = false;
    pending += count;
    update();
  };
  const finish = (count: number, success: boolean) => {
    if (!success) failed = true;
    pending -= count;
    if (!pending && failed) {
      failures++;
      held = null;
    }
    update();
  };
  const endNativeBatch = (id: number, success: boolean) => {
    const batch = nativeBatches.get(id);
    if (!batch) return;
    nativeBatches.delete(id);
    batch.endWatch();
    pendingImages -= batch.count;
    // A failed provider finishes without a URL.
    finish(batch.count, success && batch.missing <= 0);
  };
  return {
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    snapshot: () => snapshot,
    isPending: () => pending > 0,
    beginContextPaste: () => {
      begin(1);
      return (success: boolean) => finish(1, success);
    },
    beginTextPaste: () => {
      pendingText++;
      begin(1);
      return (success: boolean) => {
        pendingText--;
        finish(1, success);
      };
    },
    afterDictation: (followUp?: ActiveTurnComposerAction) => {
      // An accepted paste can start and fail entirely between the tap and transcription.
      const previousFailures = failures;
      return () => {
        if (failures !== previousFailures) return;
        held = { followUp };
        update();
      };
    },
    imagesPending: (delta: number, id: number) => {
      // iOS reports providers before it has URLs.
      if (delta < 0) endNativeBatch(id, true);
      if (delta <= 0) return;
      pendingImages += delta;
      nativeBatches.set(id, {
        count: delta,
        missing: delta,
        endWatch: watchAttachmentLoad(
          () => draftKey,
          () => endNativeBatch(id, false),
        ),
      });
      begin(delta);
    },
    deferSend: (followUp?: ActiveTurnComposerAction) => {
      if (!pending) return false;
      held = { followUp };
      return true;
    },
    take: (send: HeldSend) => {
      if (held !== send || pending) return false;
      held = null;
      return true;
    },
    /** Null for URLs of a native paste that is no longer waited for. */
    beginImages: (count: number, id?: number) => {
      const batch = id === undefined ? undefined : nativeBatches.get(id);
      if (id !== undefined && !batch) return null;
      if (batch) batch.missing -= count;
      pendingImages += count;
      begin(1);
      return (success: boolean) => {
        pendingImages -= count;
        finish(1, success);
      };
    },
    dispose: () => {
      for (const batch of nativeBatches.values()) batch.endWatch();
    },
  };
}

export function useSubmitAfterNativeImages(props: {
  readonly draftKey: string;
  readonly readResetGeneration: () => number;
  readonly blocked: boolean;
  readonly onPasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  /** Files of a paste the user stopped waiting for before the editor delivered them. */
  readonly onDiscardImages: (uris: ReadonlyArray<string>) => void;
  readonly onSubmit: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const { draftKey } = props;
  const generation = props.readResetGeneration();
  const initial = () => ({ draftKey, generation, queue: createPasteQueue(draftKey) });
  const [current, setCurrent] = useState(initial);
  if (current.draftKey !== draftKey || current.generation !== generation) setCurrent(initial());
  const { queue } = current;
  const { pendingImages, pendingText, released } = useSyncExternalStore(
    queue.subscribe,
    queue.snapshot,
  );
  const sendReleased = useEffectEvent((send: HeldSend) => {
    if (generation === props.readResetGeneration() && queue.take(send))
      props.onSubmit(send.followUp);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- submit from the render containing both the transcript and imported paste
  useEffect(() => {
    if (released && !props.blocked) sendReleased(released);
  }, [released, props.blocked]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the slow-load timers of a queue whose draft was reset, replaced or unmounted
  useEffect(() => queue.dispose, [queue]);
  return {
    ...queue,
    pendingImages,
    pendingText,
    pasteImages: (uris: ReadonlyArray<string>, batch?: number) => {
      const finish = queue.beginImages(uris.length, batch);
      if (!finish) return props.onDiscardImages(uris);
      return props.onPasteImages(uris).then(finish, () => finish(false));
    },
  };
}
