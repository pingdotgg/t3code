import { useGT } from "gt-react";
import { MessageSquareTextIcon } from "lucide-react";

import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { parseJarvisTell } from "./jarvisTell";

export function useJarvisTellBannerItem(
  threadRef: ComposerThreadTarget,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const prompt = useComposerDraftStore((state) => state.getComposerDraft(threadRef)?.prompt ?? "");
  const parsed = parseJarvisTell(prompt);
  if (!parsed) return null;
  const { title, source } = parsed;

  function dismiss() {
    const store = useComposerDraftStore.getState();
    const current = parseJarvisTell(store.getComposerDraft(threadRef)?.prompt ?? "");
    if (current?.title === title && current.source === source) {
      store.setPrompt(threadRef, current.rest);
    }
  }

  return {
    id: "jarvis-tell",
    variant: "info",
    icon: <MessageSquareTextIcon />,
    title: gt("About {title}", { title }),
    description: source,
    dismissLabel: gt("Remove card context"),
    onDismiss: dismiss,
  };
}
