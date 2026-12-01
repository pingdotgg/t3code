import { useSyncExternalStore } from "react";

import type { ConnHostState, ConnPanelClient } from "./host";
import type { AnyTool } from "./panel";

/** Re-renders when Conn pushes a new theme, context, or bridge. */
export function useConnHost<T extends Record<string, AnyTool>>(
  client: ConnPanelClient<T>,
): ConnHostState {
  return useSyncExternalStore(client.subscribe, client.getState, client.getState);
}
