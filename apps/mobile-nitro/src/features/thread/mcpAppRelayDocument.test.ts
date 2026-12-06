import { MCP_APP_DOCUMENT_MESSAGE, MCP_APP_DOCUMENT_TIMEOUT_MS } from "@t3tools/shared/mcpApp";
import { expect, it, vi } from "vite-plus/test";

import { mcpAppRelayDocument } from "./mcpAppRelayDocument.ts";

const SECRET = "secret";
const PROOF = "document-proof";
const REQUEST = { jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "ui://a" } };

type Listener = (event: unknown) => void;

// Runs the relay page's script against stand-ins for the page, its app frame and the native view.
function runRelay() {
  const html = mcpAppRelayDocument("https://environment.test/app", "", SECRET, PROOF);
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
  const relayed: Array<unknown> = [];
  const toFrameWindow: Array<unknown> = [];
  const listeners = new Map<string, Listener>();
  const frameWindow = {
    postMessage: (message: unknown) => {
      toFrameWindow.push(message);
    },
  };
  const frame = {
    contentWindow: frameWindow,
    src: "",
    setAttribute: () => {},
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(`frame:${type}`, listener);
    },
  };
  const page = {
    ReactNativeWebView: {
      postMessage: (text: string) => {
        const envelope = JSON.parse(text) as { readonly secret: string; readonly message: unknown };
        if (envelope.secret === SECRET) relayed.push(envelope.message);
      },
    },
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, listener);
    },
  };
  // The relay exists only as page source; this runs that source.
  new Function("window", "document", "navigator", "location", script)(
    page,
    { createElement: () => frame, activeElement: null, body: { append: () => {} } },
    {},
    { origin: "null" },
  );
  return {
    relayed,
    toFrameWindow,
    fromFrame: (data: unknown, ports: ReadonlyArray<unknown> = []) =>
      listeners.get("message")!({ source: frameWindow, data, ports }),
    frameLoaded: () => listeners.get("frame:load")!({}),
    // The native view posts host messages to the page as events from the page itself.
    toApp: (message: unknown) =>
      listeners.get("message")!({ source: page, data: { t3Host: message }, ports: [] }),
  };
}

it("relays nothing for a frame whose document did not hand over a port", () => {
  const relay = runRelay();
  relay.fromFrame(REQUEST);
  expect(relay.relayed).toEqual([{ t3: "unlinked" }]);

  // The frame's next page gets the same window, and nothing more.
  relay.frameLoaded();
  relay.fromFrame({ ...REQUEST, id: 2 });
  relay.fromFrame({ t3: MCP_APP_DOCUMENT_MESSAGE, proof: PROOF }, [makePort()]);
  relay.fromFrame({ ...REQUEST, id: 3 });
  relay.toApp({ jsonrpc: "2.0", id: 1, result: {} });
  expect(relay.relayed).toEqual([{ t3: "unlinked" }]);
  expect(relay.toFrameWindow).toEqual([]);
});

function makePort(toPort: Array<unknown> = []) {
  return {
    onmessage: null as Listener | null,
    close: vi.fn(),
    postMessage: (message: unknown) => {
      toPort.push(message);
    },
  };
}

it("closes an unverified port and does not establish a bridge", () => {
  const relay = runRelay();
  const port = makePort();
  relay.fromFrame({ t3: MCP_APP_DOCUMENT_MESSAGE, proof: "other-document" }, [port]);
  expect(port.close).toHaveBeenCalledOnce();
  expect(relay.relayed).toEqual([{ t3: "unlinked" }]);
});

it("reports a loaded document that sends no bootstrap", () => {
  vi.useFakeTimers();
  try {
    const relay = runRelay();
    relay.frameLoaded();
    vi.advanceTimersByTime(MCP_APP_DOCUMENT_TIMEOUT_MS);
    expect(relay.relayed).toEqual([{ t3: "unlinked" }]);
  } finally {
    vi.useRealTimers();
  }
});

it("relays confirmed messages only while the document is live", () => {
  const relay = runRelay();
  const toPort: Array<unknown> = [];
  const port = makePort(toPort);
  relay.fromFrame({ t3: MCP_APP_DOCUMENT_MESSAGE, proof: PROOF }, [port]);
  relay.fromFrame(REQUEST);
  expect(relay.relayed).toEqual([]);
  expect(toPort).toEqual([{ alive: 0 }]);

  port.onmessage!({ data: { alive: 0 } });
  expect(relay.relayed).toEqual([REQUEST]);

  relay.toApp({ jsonrpc: "2.0", id: 1, result: {} });
  expect(toPort[1]).toEqual({ message: { jsonrpc: "2.0", id: 1, result: {} }, origin: "null" });

  // A frame cannot pose as the host: its `t3Host` is an app message awaiting confirmation.
  relay.fromFrame({ t3Host: { jsonrpc: "2.0", id: 2, result: {} } });
  expect(toPort[2]).toEqual({ alive: 1 });

  const fromPort = port.onmessage!;
  relay.fromFrame(REQUEST);
  fromPort({ data: { closed: true } });
  fromPort({ data: { alive: 2 } });
  relay.toApp({ jsonrpc: "2.0", id: 1, result: {} });
  expect(port.close).toHaveBeenCalledOnce();
  expect(relay.relayed).toEqual([REQUEST, { t3: "navigated" }]);
  expect(toPort).toHaveLength(4);
  expect(relay.toFrameWindow).toEqual([]);
});
