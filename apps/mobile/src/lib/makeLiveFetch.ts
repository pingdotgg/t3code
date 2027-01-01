const IDLE_LIMIT_MS = 20_000;
// A request cancelled sooner, as when another address answers first, was not stuck.
const STUCK_AFTER_MS = 1_000;

/**
 * `dropIdle` drops the unused connections of every host, so an origin that cannot have one of its
 * own must not ask for it: each new origin would cost all the others a handshake.
 */
export function makeLiveFetch(dropIdle: () => void, send: typeof fetch): typeof fetch {
  // When each origin last answered, or 0 if its last request failed.
  const answeredAt = new Map<string, number>();
  let lastAnswerAt: number | undefined;

  return async (input, init) => {
    const { origin, protocol } = new URL(input instanceof Request ? input.url : input);
    const sentAt = Date.now();
    // HTTP/2 hosts with one address and certificate share a connection, so a new origin can get
    // one that another left unused.
    const usedAt = answeredAt.get(origin) ?? lastAnswerAt;
    if (usedAt !== undefined && sentAt - usedAt > IDLE_LIMIT_MS) {
      dropIdle();
      // HTTP/1 closes the connection of a failed request, so none is left until the origin answers.
      if (protocol === "http:") answeredAt.delete(origin);
    }
    try {
      const response = await send(input, init);
      lastAnswerAt = Date.now();
      answeredAt.set(origin, lastAnswerAt);
      return response;
    } catch (error) {
      const cancelled = init?.signal?.aborted === true && Date.now() - sentAt < STUCK_AFTER_MS;
      if (!cancelled && (protocol === "https:" || answeredAt.has(origin))) {
        answeredAt.set(origin, 0);
      }
      throw error;
    }
  };
}
