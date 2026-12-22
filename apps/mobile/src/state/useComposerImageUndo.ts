import { useAtomValue } from "@effect/atom-react";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import type { ComposerEditorProps } from "../native/T3ComposerEditor.types";
import { composerImageHistories, composerImageUndoAtom } from "./composerImageUndo";
import { replayComposerDraftImages } from "./use-composer-drafts";

/** What a native editor needs to undo the draft's image changes in order with its text. */
export function useComposerImageUndo(
  draftKey: string,
  /** Attachments of the message that the draft does not hold. */
  countHeldElsewhere: () => number,
): Required<Pick<ComposerEditorProps, "imageUndo" | "onReplayImages" | "onImageRedoEnd">> {
  const m = useMessages();
  return {
    imageUndo: { draft: draftKey, ...useAtomValue(composerImageUndoAtom(draftKey)) },
    onImageRedoEnd: () => composerImageHistories.dropRedo(draftKey),
    onReplayImages: (stepId, undo) => {
      if (replayComposerDraftImages(draftKey, stepId, undo, countHeldElsewhere())) return;
      Dialog.alert(
        m(msg("Could not attach photo or video")),
        m(
          msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
        ),
      );
    },
  };
}
