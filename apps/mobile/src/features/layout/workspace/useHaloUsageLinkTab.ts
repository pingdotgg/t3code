import { useRoute } from "@react-navigation/native";
import { useEffect } from "react";

import { isHaloUsageLinkParams } from "./halo-phone-tabs";
import { useWorkspaceTabControls } from "./WorkspaceTabsContext";

// Module-level, so a remounted Home doesn't reapply a link it already handled.
let handledRequest: number | undefined;

/** Selects the Usage tab once for each Usage link that lands on Home. */
export function useHaloUsageLinkTab() {
  const params = useRoute().params;
  const dispatch = useWorkspaceTabControls()?.dispatch;
  const request = isHaloUsageLinkParams(params) ? params.tabRequestId : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies a navigation link's tab request to the workspace tab store
  useEffect(() => {
    if (request === undefined || request === handledRequest || !dispatch) return;
    handledRequest = request;
    dispatch({ type: "select", tab: "usage" });
  }, [request, dispatch]);
}
