import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { openBrowserPopout } from "~/browser/browserPopoutStore";
import { toastManager } from "~/components/ui/toast";

export function useOpenBrowserPopout(
  threadRef: ScopedThreadRef,
  tabId: string | null,
  runtimeTabId: string | null,
) {
  const gt = useGT();
  return () => {
    if (!tabId || !runtimeTabId) return;
    void openBrowserPopout(threadRef, tabId, runtimeTabId).catch(() => {
      toastManager.add({ type: "error", title: gt`Unable to pop out preview` });
    });
  };
}
