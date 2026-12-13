import { useGT } from "gt-react";
import { use, useEffect, useState } from "react";
import { FindBar } from "../FindBar";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { previewBridge } from "./previewBridge";

interface PreviewFindBarProps {
  readonly tabId: string;
  readonly focusRequestId: number;
  readonly visible: boolean;
  readonly onClose: () => void;
}

export function PreviewFindBar({ tabId, focusRequestId, visible, onClose }: PreviewFindBarProps) {
  const gt = useGT();
  const hidden = use(HiddenThreadContext);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ active: number; matches: number } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Chromium find results for this tab and stops the search on unmount
  useEffect(() => {
    if (!previewBridge) return;
    const unsubscribe = previewBridge.onFindResult((event) => {
      if (event.tabId !== tabId) return;
      // Chromium reports -1 for a field an update leaves unchanged.
      setResult((previous) => ({
        active: event.activeMatchOrdinal >= 0 ? event.activeMatchOrdinal : (previous?.active ?? 0),
        matches: event.matches >= 0 ? event.matches : (previous?.matches ?? 0),
      }));
    });
    return () => {
      unsubscribe();
      void previewBridge?.stopFindInPage(tabId).catch(() => undefined);
    };
  }, [tabId]);

  const search = (text: string, options: { forward: boolean; newSession: boolean }) => {
    if (!previewBridge) return;
    void previewBridge.findInPage(tabId, text, options).catch(() => undefined);
  };

  const handleQueryChange = (next: string) => {
    setQuery(next);
    if (next.length === 0) {
      setResult(null);
      void previewBridge?.stopFindInPage(tabId).catch(() => undefined);
      return;
    }
    search(next, { forward: true, newSession: true });
  };

  const step = (forward: boolean) => {
    if (query.length === 0) return;
    search(query, { forward, newSession: false });
  };

  const hasQuery = query.length > 0;
  return (
    <FindBar
      label={gt`Find in page`}
      query={query}
      countLabel={
        hasQuery && result ? `${result.matches === 0 ? 0 : result.active}/${result.matches}` : ""
      }
      noResults={hasQuery && result !== null && result.matches === 0}
      navigationDisabled={!result || result.matches === 0}
      focusRequestId={focusRequestId}
      onQueryChange={handleQueryChange}
      onStep={step}
      onClose={onClose}
      stepShortcutEnabled={visible && !hidden}
    />
  );
}
