import { afterEach, expect, it, vi } from "@effect/vitest";
import { MCP_APP_DOCUMENT_MESSAGE, MCP_APP_DOCUMENT_TIMEOUT_MS } from "@t3tools/shared/mcpApp";

import { attachMcpAppDocumentLink } from "./mcpAppDocumentLink.ts";

const PROOF = "document-proof";

// Node's MessageEvent takes only a MessagePort as its source, so one stands in for the frame's window.
const makeFrame = () => {
  const window = new MessageChannel();
  const frame = Object.assign(new EventTarget(), { contentWindow: window.port1 });
  return { frame, close: () => window.port1.close() };
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

it("closes a port with the wrong document proof", () => {
  const { frame, close: closeFrame } = makeFrame();
  const host = new EventTarget();
  const channel = new MessageChannel();
  const close = vi.spyOn(channel.port1, "close");
  const stop = vi.fn();
  const deliver = vi.fn();
  const link = attachMcpAppDocumentLink(frame, PROOF, deliver, stop, host);
  cleanups.push(link.dispose, closeFrame, () => channel.port2.close());

  host.dispatchEvent(
    new MessageEvent("message", {
      source: frame.contentWindow,
      data: { t3: MCP_APP_DOCUMENT_MESSAGE, proof: "other-document" },
      ports: [channel.port1],
    }),
  );
  expect(stop).toHaveBeenCalledExactlyOnceWith("missing");
  expect(close).toHaveBeenCalledOnce();
  expect(deliver).not.toHaveBeenCalled();
});

it("stops a loaded frame with no bootstrap", () => {
  vi.useFakeTimers();
  const { frame, close } = makeFrame();
  const stop = vi.fn();
  const link = attachMcpAppDocumentLink(frame, PROOF, vi.fn(), stop, new EventTarget());
  cleanups.push(link.dispose, close);

  frame.dispatchEvent(new Event("load"));
  vi.advanceTimersByTime(MCP_APP_DOCUMENT_TIMEOUT_MS);
  expect(stop).toHaveBeenCalledExactlyOnceWith("missing");
});

it("stops the bridge when the proven document loads another page", () => {
  const { frame, close } = makeFrame();
  const host = new EventTarget();
  const channel = new MessageChannel();
  const stop = vi.fn();
  const link = attachMcpAppDocumentLink(frame, PROOF, vi.fn(), stop, host);
  cleanups.push(link.dispose, close, () => channel.port2.close());

  frame.dispatchEvent(new Event("load"));
  host.dispatchEvent(
    new MessageEvent("message", {
      source: frame.contentWindow,
      data: { t3: MCP_APP_DOCUMENT_MESSAGE, proof: PROOF },
      ports: [channel.port1],
    }),
  );
  frame.dispatchEvent(new Event("load"));
  expect(stop).toHaveBeenCalledExactlyOnceWith("navigated");
});
