import { MCP_APP_DOCUMENT_MESSAGE, MCP_APP_DOCUMENT_TIMEOUT_MS } from "@t3tools/shared/mcpApp";

const MAX_UNCONFIRMED_MESSAGES = 256;

/** The app's frame: its window posts the messages, and it fires `load` for each document. */
export interface McpAppDocumentFrame extends EventTarget {
  readonly contentWindow: unknown;
}

export type McpAppDocumentStop = "missing" | "navigated";

// A thread pop-out's window makes its own `MessageEvent`s, which `instanceof` would refuse.
const isMessageEvent = (event: Event): event is MessageEvent =>
  "data" in event && "ports" in event && "source" in event;

/**
 * apps/web mcpAppDocumentLink: the bridge follows the port the served document hands over with its
 * proof, and acts on a message only once that document confirms it sent it. No bootstrap, a
 * second load, or the document closing its port stops the link for good.
 */
export function attachMcpAppDocumentLink(
  frame: McpAppDocumentFrame,
  proof: string,
  deliver: (data: unknown) => void,
  onStop: (reason: McpAppDocumentStop) => void,
  host: EventTarget = window,
) {
  let port: MessagePort | undefined;
  let disposed = false;
  let loaded = false;
  let handshakeTimeout: ReturnType<typeof setTimeout> | undefined;
  let nextProbe = 0;
  const unconfirmed = new Map<number, unknown>();

  const dispose = () => {
    disposed = true;
    clearTimeout(handshakeTimeout);
    host.removeEventListener("message", receive);
    frame.removeEventListener("load", onLoad);
    if (port !== undefined) {
      port.onmessage = null;
      port.close();
      port = undefined;
    }
    unconfirmed.clear();
  };
  const stop = (reason: McpAppDocumentStop) => {
    dispose();
    onStop(reason);
  };
  const receive = (event: Event) => {
    if (!isMessageEvent(event)) return;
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
    if (unconfirmed.size >= MAX_UNCONFIRMED_MESSAGES) return;
    unconfirmed.set(nextProbe, event.data);
    port.postMessage({ alive: nextProbe++ });
  };
  const onLoad = () => {
    if (loaded) {
      stop(port === undefined ? "missing" : "navigated");
    } else if (port === undefined) {
      // The bootstrap's message and the frame's load arrive in either order.
      handshakeTimeout = setTimeout(() => stop("missing"), MCP_APP_DOCUMENT_TIMEOUT_MS);
    }
    loaded = true;
  };

  host.addEventListener("message", receive);
  frame.addEventListener("load", onLoad);
  return {
    dispose,
    post: (message: unknown) => {
      port?.postMessage({ message, origin: window.location.origin });
    },
  };
}
