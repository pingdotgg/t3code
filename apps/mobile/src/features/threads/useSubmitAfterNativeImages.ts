import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";

import type { PendingImagePaste } from "../../native/T3ComposerEditor.types";
import {
  composerDraftImportsMoved,
  startComposerDraftOperation,
} from "../../state/composerDraftOperations";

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
      pendingImages += delta;
      if (delta > 0) {
        begin(delta);
        missingImages += delta;
      } else if (delta < 0) finish(-delta, true);
    },
    /** The composer left the draft; neither a held send nor a dictated one may follow it. */
    dropHeldSend: () => {
      failures++;
      held = null;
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
      pendingImages += count;
      begin(1);
      missingImages = Math.max(0, missingImages - count);
      return (success: boolean) => {
        pendingImages -= count;
        finish(1, success);
      };
    },
  };
}

type PasteQueue = ReturnType<typeof createPasteQueue>;

export function useSubmitAfterNativeImages(props: {
  readonly draftKey: string;
  readonly readResetGeneration: () => number;
  readonly blocked: boolean;
  readonly onPasteImages: (uris: ReadonlyArray<string>, draftKey: string) => Promise<boolean>;
  readonly onSubmit: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const { draftKey } = props;
  const generation = props.readResetGeneration();
  const [current, setCurrent] = useState(() => ({
    draftKey,
    generation,
    queue: createPasteQueue(),
    parked: new Map<string, PasteQueue>(),
  }));
  if (current.draftKey !== draftKey || current.generation !== generation) {
    // Pastes keep loading into a draft the composer left, so coming back shows and awaits them.
    const parked = new Map([...current.parked].filter(([, queue]) => queue.isPending()));
    let queue: PasteQueue | undefined;
    if (current.draftKey !== draftKey) {
      current.queue.dropHeldSend();
      if (composerDraftImportsMoved(current.draftKey, draftKey)) queue = current.queue;
      else {
        queue = parked.get(draftKey);
        if (current.queue.isPending()) parked.set(current.draftKey, current.queue);
      }
      parked.delete(draftKey);
    }
    setCurrent({ draftKey, generation, queue: queue ?? createPasteQueue(), parked });
  }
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
  const pasteImages = (uris: ReadonlyArray<string>, target = draftKey) => {
    const finish = queue.beginImages(uris.length);
    return props.onPasteImages(uris, target).then(finish, () => finish(false));
  };
  return {
    ...queue,
    pendingImages,
    pendingText,
    pasteImages,
    /** iOS: the editor accepted a paste for this draft, wherever the draft is once it is read. */
    receiveImages: (): PendingImagePaste => {
      const operation = startComposerDraftOperation(draftKey, "receiving");
      let receiving = 0;
      return {
        pending: (delta) => {
          receiving += delta;
          queue.imagesPending(delta);
          if (receiving === 0) operation.finish();
        },
        paste: (uris) => {
          if (!operation.signal.aborted) void pasteImages(uris, operation.draftKey());
        },
      };
    },
  };
}
