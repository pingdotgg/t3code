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
  type DraftPendingState = {
    pendingCount: number;
    failed: boolean;
    heldSend: HeldSend | null;
  };
  const pendingByDraft = useRef(new Map<string, DraftPendingState>());
  const [releasedSend, setReleasedSend] = useState<HeldSend | null>(null);
  const consumedSend = useRef<HeldSend | null>(null);
  const sendReleased = useEffectEvent((held: HeldSend) => {
    if (held.draftKey === props.draftKey && held.generation === props.readResetGeneration()) {
      props.onSubmit(held.followUp);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- submits from the render where the native images joined the draft
  useEffect(() => {
    if (!releasedSend || props.blocked || consumedSend.current === releasedSend) return;
    consumedSend.current = releasedSend;
    sendReleased(releasedSend);
  }, [releasedSend, props.blocked]);
  return {
    deferSend: (followUp?: ActiveTurnComposerAction) => {
      const state = pendingByDraft.current.get(props.draftKey);
      if (!state || state.pendingCount === 0) return false;
      state.heldSend = {
        draftKey: props.draftKey,
        generation: props.readResetGeneration(),
        followUp,
      };
      return true;
    },
    pasteImages: (uris: ReadonlyArray<string>) => {
      const draftKey = props.draftKey;
      let state = pendingByDraft.current.get(draftKey);
      if (!state) {
        state = { pendingCount: 0, failed: false, heldSend: null };
        pendingByDraft.current.set(draftKey, state);
      }
      if (state.pendingCount === 0) state.failed = false;
      state.pendingCount += 1;
      const finish = (success: boolean) => {
        if (!success) state.failed = true;
        state.pendingCount -= 1;
        if (state.pendingCount === 0) {
          const held = state.heldSend;
          const hadFailure = state.failed;
          pendingByDraft.current.delete(draftKey);
          if (held && !hadFailure) setReleasedSend(held);
        }
      };
      return props.onPasteImages(uris).then(finish, (error: unknown) => {
        finish(false);
        throw error;
      });
    },
  };
}
