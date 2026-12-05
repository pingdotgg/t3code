import type { PreparedConnection } from "@t3tools/client-runtime/connection";

import { onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import { launchSocketFor, makeLaunchState } from "./launchState.logic.ts";

const LAUNCH_STATE_PATH = "launch-state.json";

export const launchState = makeLaunchState({
  read: () => t3Platform().readCacheFileSync(LAUNCH_STATE_PATH),
  write: (contents) => t3Platform().writeCacheFile(LAUNCH_STATE_PATH, contents),
  now: () => Date.now(),
  schedule: (flush) => void setTimeout(flush, 250),
});

// The app can be suspended before the pause above ends.
onAppStateChange((state) => {
  if (state === "background") launchState.flush();
});

/** Saves the socket of a validated header connection for native to open at the next launch. */
export function rememberValidatedSocket(input: {
  readonly prepared: PreparedConnection;
  readonly socketUrl: string;
}): void {
  const socket = launchSocketFor(input.prepared, input.socketUrl);
  // A route that may not open early, such as a ticket fallback, leaves the saved socket alone:
  // native dials it only while the catalog still holds that route and its credential.
  if (socket !== undefined) launchState.setSocket(input.prepared.environmentId, socket);
}
