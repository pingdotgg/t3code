import { requireOptionalNativeModule } from "expo";

import { makeLiveFetch } from "./makeLiveFetch";

// Only Android has this function, and only in builds that ship it.
const native = requireOptionalNativeModule<{ dropIdleFetchConnections?(): void }>(
  "T3NativeControls",
);

/**
 * Android's HTTP client keeps an unused connection for minutes and does not notice when the network
 * silently drops it, so every request sent on it hangs. After a pause or a failure, use a new one.
 */
export const liveFetch: typeof fetch = native?.dropIdleFetchConnections
  ? makeLiveFetch(
      () => native.dropIdleFetchConnections?.(),
      (input, init) => fetch(input, init),
    )
  : (input, init) => fetch(input, init);
