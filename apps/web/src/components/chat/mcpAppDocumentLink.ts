import {
  MCP_APP_DOCUMENT_MESSAGE,
  MCP_APP_DOCUMENT_TIMEOUT_MS,
  MCP_APP_INPUT_MESSAGE,
} from "@t3tools/shared/mcpApp";

const MAX_UNCONFIRMED_MESSAGES = 256;

export function attachMcpAppDocumentLink(
  frame: HTMLIFrameElement,
  proof: string,
  deliver: (data: unknown) => void,
  onStop: (reason: "missing" | "navigated") => void,
  /** `activated` only when the browser confirms that the user just acted in this very frame. */
  onInput: (input: { readonly activated: boolean; readonly escape: boolean }) => void,
) {
  // The app posts to the window it is drawn in, which is a thread pop-out's own.
  const view = frame.ownerDocument.defaultView ?? window;
  let port: MessagePort | undefined;
  let disposed = false;
  let loaded = false;
  let handshakeTimeout: ReturnType<typeof setTimeout> | undefined;
  let nextProbe = 0;
  const unconfirmed = new Map<number, unknown>();

  const dispose = () => {
    disposed = true;
    clearTimeout(handshakeTimeout);
    view.removeEventListener("message", receive);
    frame.removeEventListener("load", onLoad);
    if (port !== undefined) {
      port.onmessage = null;
      port.close();
      port = undefined;
    }
    unconfirmed.clear();
  };
  const stop = (reason: "missing" | "navigated") => {
    dispose();
    onStop(reason);
  };
  const receive = (event: MessageEvent) => {
    if (disposed || event.source === null || event.source !== frame.contentWindow) return;
    if (port === undefined) {
      const candidate = event.ports[0];
      if (
        event.data?.t3 !== MCP_APP_DOCUMENT_MESSAGE ||
        event.data?.proof !== proof ||
        event.ports.length !== 1 ||
        candidate === undefined
      ) {
        for (const transferred of event.ports) transferred.close();
        stop("missing");
        return;
      }
      clearTimeout(handshakeTimeout);
      port = candidate;
      port.onmessage = (reply: MessageEvent) => {
        if (disposed) return;
        if (reply.data?.closed === true) {
          stop("navigated");
          return;
        }
        const probe: unknown = reply.data?.alive;
        if (typeof probe !== "number" || !unconfirmed.has(probe)) return;
        const data = unconfirmed.get(probe);
        unconfirmed.delete(probe);
        deliver(data);
      };
      return;
    }
    if (event.data?.t3 === MCP_APP_INPUT_MESSAGE) {
      // Chromium only, and not in the DOM types yet.
      const { userActivation } = event as { readonly userActivation?: UserActivation | null };
      onInput({
        activated: userActivation?.isActive === true,
        escape: event.data.escape === true,
      });
      return;
    }
    if (unconfirmed.size >= MAX_UNCONFIRMED_MESSAGES) return;
    unconfirmed.set(nextProbe, event.data);
    port.postMessage({ alive: nextProbe++ });
  };
  const onLoad = () => {
    if (loaded) {
      stop(port === undefined ? "missing" : "navigated");
    } else if (port === undefined) {
      // The bootstrap message and iframe load can arrive in either order.
      handshakeTimeout = setTimeout(() => stop("missing"), MCP_APP_DOCUMENT_TIMEOUT_MS);
    }
    loaded = true;
  };

  view.addEventListener("message", receive);
  frame.addEventListener("load", onLoad);
  return {
    dispose,
    post: (message: unknown) => {
      port?.postMessage({ message, origin: window.location.origin });
    },
  };
}
