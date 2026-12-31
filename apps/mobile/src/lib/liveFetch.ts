import { requireOptionalNativeModule } from "expo";

const IDLE_LIMIT_MS = 20_000;

// Only Android has this function, and only in builds that ship it.
const native = requireOptionalNativeModule<{ dropIdleFetchConnections?(): void }>(
  "T3NativeControls",
);

const answeredAt = new Map<string, number>();

/**
 * Android's HTTP client keeps an unused connection for minutes and does not notice when the network
 * silently drops it, so every request sent on it hangs. After a pause or a failure, use a new one.
 */
export const liveFetch: typeof fetch = async (input, init) => {
  if (!native?.dropIdleFetchConnections) return fetch(input, init);
  const { origin } = new URL(input instanceof Request ? input.url : input);
  if (Date.now() - (answeredAt.get(origin) ?? 0) > IDLE_LIMIT_MS) {
    native.dropIdleFetchConnections();
  }
  try {
    const response = await fetch(input, init);
    answeredAt.set(origin, Date.now());
    return response;
  } catch (error) {
    answeredAt.delete(origin);
    throw error;
  }
};
