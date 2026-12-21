import { collectComposerLinks } from "@t3tools/client-runtime/composer-links";
import { useState } from "react";

/** Render-phase state, like the editors' inline tokens, so an abandoned render leaves no chip behind. */
export function useComposerLinkTokens(value: string) {
  const [confirmed, setConfirmed] = useState(() => ({
    value,
    tokens: collectComposerLinks(value),
  }));
  if (confirmed.value === value) return confirmed.tokens;
  const tokens = collectComposerLinks(value, confirmed.tokens);
  setConfirmed({ value, tokens });
  return tokens;
}
