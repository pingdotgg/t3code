import { msg } from "gt-react";
import { useEffect, useEffectEvent } from "react";
import type { AssistantCitationRequest } from "~/components/chat/AssistantCitationSource";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";

/** Panel quotes do not have timeline rows. Do not detach the timeline or page its history. */
export function useTimelineQuote(request: AssistantCitationRequest | null) {
  const kind = request?.citation.source?.kind;
  const panel = kind === "file" || kind === "pdf" || kind === "diff" || kind === "terminal";
  const key = panel ? request?.key : null;
  const readCitation = useEffectEvent(() => request?.citation);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one reveal per router activation, not per decoded citation object
  useEffect(() => {
    const citation = readCitation();
    if (!key || !citation) return;
    let cancelled = false;
    const reveal = async () => {
      const adapter =
        kind === "terminal"
          ? (await import("./terminalQuotes")).revealTerminalQuote
          : (await import("./documentQuotes")).revealDocumentQuote;
      return !cancelled && adapter(citation);
    };
    void reveal()
      .catch(() => false)
      .then((found) => {
        if (!cancelled && !found)
          toastManager.add({
            type: "warning",
            title: m(msg("The quoted text is unavailable or has changed")),
            description: m(msg("The selected text is still saved in your citation.")),
          });
      });
    return () => {
      cancelled = true;
    };
  }, [key, kind]);
  return panel ? null : request;
}
