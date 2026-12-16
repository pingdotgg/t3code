import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { openBrowserPopout } from "~/browser/browserPopoutStore";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { toastManager } from "~/components/ui/toast";

export function useOpenBrowserPopout(
  threadRef: ScopedThreadRef,
  tabId: string | null,
  runtimeTabId: string | null,
  floatHost = threadRef,
) {
  const gt = useGT();
  const owner = useOwnerWindow();
  return () => {
    if (!tabId || !runtimeTabId) return;
    void openBrowserPopout({ threadRef, tabId, key: runtimeTabId, floatHost }, owner).catch(() => {
      toastManager.add({ type: "error", title: gt`Unable to pop out preview` });
    });
  };
}
