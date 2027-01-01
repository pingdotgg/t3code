const IDLE_LIMIT_MS = 20_000;
// A request cancelled sooner, as when another address answers first, was not stuck.
const STUCK_AFTER_MS = 1_000;

/**
 * `dropIdle` drops the unused connections of every host, so an origin that cannot have one must
 * not ask for it: each new origin would cost all the others a handshake.
 */
export function makeLiveFetch(dropIdle: () => void, send: typeof fetch): typeof fetch {
  // When each origin last answered, or 0 if its last request failed. Only origins that can have a
  // connection in the pool are here.
  const answeredAt = new Map<string, number>();

  return async (input, init) => {
    const { origin, protocol } = new URL(input instanceof Request ? input.url : input);
    const secure = protocol === "https:";
    const sentAt = Date.now();
    // HTTP/2 hosts with one address and certificate share a connection, so a new HTTPS origin can
    // get one that any other left unused. HTTP/1 has no such sharing.
    const usable = answeredAt.has(origin)
      ? [origin]
      : secure
        ? [...answeredAt.keys()].filter((other) => other.startsWith("https:"))
        : [];
    if (usable.some((other) => sentAt - answeredAt.get(other)! > IDLE_LIMIT_MS)) {
      dropIdle();
      answeredAt.clear();
    }
    try {
      // Cookies make Android load its WebView engine, about 100 ms at the first request. Every host
      // called through here takes its credential from a header or the address.
      const credentials =
        init?.credentials ?? (input instanceof Request ? input.credentials : "omit");
      const response = await send(input, { ...init, credentials });
      answeredAt.set(origin, Date.now());
      return response;
    } catch (error) {
      const cancelled = init?.signal?.aborted === true && Date.now() - sentAt < STUCK_AFTER_MS;
      // HTTP/1 closes the connection of a failed request. Another request can keep a dead HTTP/2
      // one from being dropped, so a failure there always counts.
      if (!cancelled && (secure || answeredAt.has(origin))) answeredAt.set(origin, 0);
      throw error;
    }
  };
}
