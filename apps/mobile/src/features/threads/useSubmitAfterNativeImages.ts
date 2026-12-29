import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { watchSlowAttachment } from "@t3tools/client-runtime/state/attachments";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";

type HeldSend = { readonly followUp?: ActiveTurnComposerAction };
type PasteState = {
  readonly pendingImages: number;
  readonly pendingText: number;
  readonly released: HeldSend | null;
};

// Each native callback and asynchronous completion keeps the queue of its original draft.
function createPasteQueue() {
  let pending = 0;
  let pendingImages = 0;
  let pendingText = 0;
  let missingImages = 0;
  // Native image loads and image imports in `pending`. Raising the epoch orphans the imports.
  let nativeImages = 0;
  let imageImports = 0;
  let imageEpoch = 0;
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
    if (!pending) {
      failed = false;
      missingImages = 0;
    }
    pending += count;
    update();
  };
  const finish = (count: number, success: boolean) => {
    if (!success) failed = true;
    pending -= count;
    if (!pending && (failed || missingImages > 0)) {
      failures++;
      held = null;
    }
    update();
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
    imagesPending: (delta: number) => {
      // iOS reports providers before it has URLs. A failed provider finishes without a URL.
      if (delta > 0) {
        pendingImages += delta;
        nativeImages += delta;
        begin(delta);
        missingImages += delta;
        return;
      }
      // Images nobody waits for anymore were already taken off.
      const settled = Math.min(-delta, nativeImages);
      if (settled === 0) return;
      pendingImages -= settled;
      nativeImages -= settled;
      finish(settled, true);
    },
    /** Drops the held send, so the draft can go without its slow images. They still join it later. */
    stopWaitingForImages: () => {
      const waiting = nativeImages + imageImports;
      if (waiting === 0) return;
      imageEpoch++;
      nativeImages = 0;
      imageImports = 0;
      pendingImages = 0;
      missingImages = 0;
      held = null;
      finish(waiting, false);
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
    beginImages: (count: number) => {
      const epoch = imageEpoch;
      pendingImages += count;
      imageImports++;
      begin(1);
      missingImages = Math.max(0, missingImages - count);
      return (success: boolean) => {
        if (epoch !== imageEpoch) return;
        pendingImages -= count;
        imageImports--;
        finish(1, success);
      };
    },
  };
}

export function useSubmitAfterNativeImages(props: {
  readonly draftKey: string;
  readonly readResetGeneration: () => number;
  readonly blocked: boolean;
  readonly onPasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  /** Asked when images stay pending for long. */
  readonly askToStopWaiting: () => Promise<boolean>;
  readonly onSubmit: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const { draftKey } = props;
  const generation = props.readResetGeneration();
  const initial = () => ({ draftKey, generation, queue: createPasteQueue() });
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
  const askToStopWaiting = useEffectEvent(props.askToStopWaiting);
  const waitingForImages = pendingImages > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times how long native image loads stay pending
  useEffect(
    () =>
      waitingForImages
        ? watchSlowAttachment(() => askToStopWaiting(), queue.stopWaitingForImages)
        : undefined,
    [waitingForImages, queue],
  );
  return {
    ...queue,
    pendingImages,
    pendingText,
    pasteImages: (uris: ReadonlyArray<string>) => {
      const finish = queue.beginImages(uris.length);
      return props.onPasteImages(uris).then(finish, () => finish(false));
    },
  };
}
