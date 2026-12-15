import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";

export function useSubmitAfterNativeImages(props: {
  readonly draftKey: string;
  readonly readResetGeneration: () => number;
  readonly blocked: boolean;
  readonly onPasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onSubmit: (followUp?: ActiveTurnComposerAction) => void;
}) {
  type HeldSend = {
    readonly draftKey: string;
    readonly generation: number;
    readonly followUp?: ActiveTurnComposerAction;
  };
  const pendingCount = useRef(0);
  const missingImages = useRef(0);
  const failed = useRef(false);
  const failedBatches = useRef(0);
  const heldSend = useRef<HeldSend | null>(null);
  const [releasedSend, setReleasedSend] = useState<HeldSend | null>(null);
  const consumedSend = useRef<HeldSend | null>(null);
  const sendReleased = useEffectEvent((held: HeldSend) => {
    if (held.draftKey === props.draftKey && held.generation === props.readResetGeneration()) {
      props.onSubmit(held.followUp);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- submit from the render containing both the transcript and imported paste
  useEffect(() => {
    if (!releasedSend || props.blocked || consumedSend.current === releasedSend) return;
    consumedSend.current = releasedSend;
    sendReleased(releasedSend);
  }, [releasedSend, props.blocked]);
  const begin = (count: number) => {
    if (pendingCount.current === 0) {
      failed.current = false;
      missingImages.current = 0;
    }
    pendingCount.current += count;
  };
  const finish = (count: number, success: boolean) => {
    if (!success) failed.current = true;
    pendingCount.current -= count;
    if (pendingCount.current !== 0) return;
    const held = heldSend.current;
    heldSend.current = null;
    if (failed.current || missingImages.current > 0) {
      failedBatches.current += 1;
    } else if (held) setReleasedSend(held);
  };
  const captureSend = (followUp?: ActiveTurnComposerAction): HeldSend => ({
    draftKey: props.draftKey,
    generation: props.readResetGeneration(),
    followUp,
  });
  return {
    isPending: () => pendingCount.current > 0,
    beginContextPaste: () => {
      begin(1);
      return (success: boolean) => finish(1, success);
    },
    afterDictation: (followUp?: ActiveTurnComposerAction) => {
      const held = captureSend(followUp);
      // An accepted paste can start and fail entirely between the tap and transcription.
      const failures = failedBatches.current;
      return () => {
        if (failedBatches.current !== failures) return;
        if (pendingCount.current > 0) heldSend.current = held;
        else setReleasedSend(held);
      };
    },
    imagesPending: (delta: number) => {
      // iOS reports providers before it has URLs. A failed provider finishes without a URL.
      if (delta > 0) {
        begin(delta);
        missingImages.current += delta;
      } else {
        finish(-delta, true);
      }
    },
    deferSend: (followUp?: ActiveTurnComposerAction) => {
      if (pendingCount.current === 0) return false;
      heldSend.current = captureSend(followUp);
      return true;
    },
    pasteImages: (uris: ReadonlyArray<string>) => {
      begin(1);
      missingImages.current = Math.max(0, missingImages.current - uris.length);
      return props.onPasteImages(uris).then(
        (success) => finish(1, success),
        (error: unknown) => {
          finish(1, false);
          throw error;
        },
      );
    },
  };
}
