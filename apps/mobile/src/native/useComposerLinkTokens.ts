import { collectComposerLinks, type ComposerLinks } from "@t3tools/client-runtime/composer-links";
import { useState } from "react";

/** Render-phase state, like the editors' inline tokens, so an abandoned render leaves no chip behind. */
export function useComposerLinkTokens(text: string) {
  const [before, setBefore] = useState<ComposerLinks>({ text: "", links: [] });
  if (before.text === text) return before.links;
  const links = collectComposerLinks(text, before);
  setBefore({ text, links });
  return links;
}
