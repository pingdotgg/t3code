import type { GatewayPlatform } from "@t3tools/client-runtime/connection";
import type { DesktopBridge } from "@t3tools/contracts";

type GatewayBridge = NonNullable<DesktopBridge["gateway"]>;

const BODILESS_STATUSES = new Set([101, 204, 205, 304]);

/** `fetch` through a sign-in profile: the host makes the request and streams the answer back. */
async function bridgedFetch(
  bridge: GatewayBridge,
  profileId: string,
  request: Request,
): Promise<Response> {
  // Aborted before it was sent, a request is never handed to the host at all.
  request.signal.throwIfAborted();
  const body = request.body === null ? undefined : new Uint8Array(await request.arrayBuffer());
  request.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // What the host has sent and the reader has not asked for yet. The host sends no more
    // than its window ahead of the acknowledgements, so this stays that small.
    const waiting: Array<Uint8Array> = [];
    let answered = false;
    let finished: "ended" | "failed" | undefined;
    let wake: (() => void) | undefined;
    const failure = () => request.signal.reason ?? new TypeError("Failed to fetch");
    const settle = (outcome: "ended" | "failed") => {
      finished ??= outcome;
      wake?.();
    };
    const control = bridge.fetch(
      {
        profileId,
        url: request.url,
        method: request.method,
        headers: [...request.headers],
        ...(body === undefined ? {} : { body }),
      },
      {
        onHead: (head) => {
          answered = true;
          const bodiless = request.method === "HEAD" || BODILESS_STATUSES.has(head.status);
          resolve(
            new Response(
              bodiless
                ? null
                : new ReadableStream<Uint8Array>(
                    {
                      // Runs once per read: one chunk is handed over and acknowledged, so a
                      // reader that stops reading stops the host reading too.
                      pull: async (controller) => {
                        while (
                          waiting.length === 0 &&
                          finished === undefined &&
                          !request.signal.aborted
                        ) {
                          await new Promise<void>((resolve) => (wake = resolve));
                        }
                        // Aborted, whatever the host had already sent: nothing more is read.
                        if (request.signal.aborted) {
                          waiting.length = 0;
                          return controller.error(failure());
                        }
                        const chunk = waiting.shift();
                        if (chunk !== undefined) {
                          control.ack();
                          controller.enqueue(chunk);
                        } else if (finished === "failed") {
                          controller.error(failure());
                        } else {
                          controller.close();
                        }
                      },
                      cancel: () => control.cancel(),
                    },
                    { highWaterMark: 0 },
                  ),
              {
                status: head.status,
                statusText: head.statusText,
                headers: head.headers.map(([name, value]): [string, string] => [name, value]),
              },
            ),
          );
        },
        onChunk: (chunk) => {
          waiting.push(chunk);
          wake?.();
        },
        onEnd: () => settle("ended"),
        onError: () => (answered ? settle("failed") : reject(failure())),
      },
    );
    request.signal.addEventListener(
      "abort",
      () => {
        control.cancel();
        wake?.();
      },
      { once: true },
    );
  });
}

/**
 * A socket the host opens through a sign-in profile. It has the part of `WebSocket` the runtime
 * drives, and can be paused: messages it is not ready for are held and not acknowledged, which
 * pauses the socket on the host.
 */
class BridgedWebSocket extends EventTarget {
  readyState = 0;
  protocol = "";
  isPaused = false;
  readonly #control: ReturnType<GatewayBridge["openSocket"]>;
  readonly #held: Array<string | Uint8Array> = [];
  // A close that arrived behind held messages. It is dispatched once they have been read.
  #heldClose: (() => void) | undefined;

  constructor(
    bridge: GatewayBridge,
    profileId: string,
    url: string,
    protocols: ReadonlyArray<string>,
  ) {
    super();
    this.#control = bridge.openSocket(
      { profileId, url, protocols: [...protocols] },
      {
        onOpen: (protocol) => {
          // One already on its way when the socket was closed does not reopen it.
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.protocol = protocol;
          this.dispatchEvent(new Event("open"));
        },
        onMessage: (data) => (this.isPaused ? void this.#held.push(data) : this.#deliver(data)),
        onClose: (code, reason) => {
          const close = () => {
            // A socket that never opened failed, as a browser's does.
            if (this.readyState === 0) this.dispatchEvent(new Event("error"));
            this.readyState = 3;
            this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
          };
          if (this.#held.length === 0) close();
          else this.#heldClose = close;
        },
      },
    );
  }

  #deliver(data: string | Uint8Array) {
    this.#control.ack();
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  send(data: string | Uint8Array) {
    this.#control.send(data);
  }

  close(code?: number, reason?: string) {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.#control.close(code, reason);
  }

  pause() {
    this.isPaused = true;
  }

  resume() {
    this.isPaused = false;
    while (!this.isPaused && this.#held.length > 0) this.#deliver(this.#held.shift()!);
    if (this.#held.length > 0) return;
    this.#heldClose?.();
    this.#heldClose = undefined;
  }
}

/**
 * How the desktop app passes a company gateway. The host keeps each sign-in in a browser
 * profile of its own and makes that machine's requests and sockets there; this window is sent
 * their answers and never a cookie. Absent in a browser tab, which has no such host.
 */
export function desktopGatewayPlatform(): GatewayPlatform | undefined {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.gateway;
  if (bridge === undefined) return undefined;
  return {
    begin: bridge.begin,
    present: bridge.present,
    discard: bridge.discard,
    list: bridge.list,
    fetch: (profileId, input, init) => bridgedFetch(bridge, profileId, new Request(input, init)),
    openWebSocket: (profileId, url, protocols) =>
      new BridgedWebSocket(
        bridge,
        profileId,
        url,
        protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : protocols,
      ),
    // The desktop app serves this path on its own origin, through the profile.
    nativeUrl: (profileId, url) => {
      const { pathname, search } = new URL(url);
      return `${window.location.origin}/.gateway/${profileId}${pathname}${search}`;
    },
  };
}
