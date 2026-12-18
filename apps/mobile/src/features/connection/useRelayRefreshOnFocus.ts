import { useIsFocused } from "@react-navigation/native";
import { useEffect, useEffectEvent } from "react";

export function useRelayRefreshOnFocus(enabled: boolean, refresh: () => void) {
  const focused = useIsFocused();
  const refreshList = useEffectEvent(refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a host can finish linking while the list is out of view
  useEffect(() => {
    if (enabled && focused) refreshList();
  }, [enabled, focused]);
}
