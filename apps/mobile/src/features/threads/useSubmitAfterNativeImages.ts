import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";

import {
  hasNewApproval,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";

type Approvals = ReadonlyArray<Pick<ThreadPendingApproval, "requestId">>;
type HeldSend = {
  readonly followUp?: ActiveTurnComposerAction;
  readonly keepFocus?: boolean;
  /** The approvals shown when Send was tapped during dictation. */
  readonly approvals?: Approvals | undefined;
};
const NO_APPROVALS: Approvals = [];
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
    afterDictation: (
      followUp?: ActiveTurnComposerAction,
      approvals: Approvals = NO_APPROVALS,
      keepFocus?: boolean,
    ) => {
      // An accepted paste can start and fail entirely between the tap and transcription.
      const previousFailures = failures;
      return () => {
        if (failures !== previousFailures) return;
        held = { followUp, approvals, keepFocus };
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
    deferSend: (followUp?: ActiveTurnComposerAction, keepFocus?: boolean) => {
      if (!pending) return false;
      held = { followUp, keepFocus };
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

export function useSubmitAfterNativeImages(props: {
  readonly draftKey: string;
  readonly readResetGeneration: () => number;
  readonly blocked: boolean;
  /** Approvals a send would decline now. */
  readonly approvals?: Approvals | undefined;
  readonly onPasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onSubmit: (followUp?: ActiveTurnComposerAction, keepFocus?: boolean) => void;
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
    if (generation !== props.readResetGeneration() || !queue.take(send)) return;
    if (send.approvals && hasNewApproval(send.approvals, props.approvals ?? NO_APPROVALS)) return;
    props.onSubmit(send.followUp, send.keepFocus);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- submit from the render containing both the transcript and imported paste
  useEffect(() => {
    if (released && !props.blocked) sendReleased(released);
  }, [released, props.blocked]);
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
