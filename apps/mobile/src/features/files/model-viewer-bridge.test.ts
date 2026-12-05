import { MODEL_MAX_BYTES } from "@t3tools/client-runtime/model-preview/limits";
import { describe, expect, it, vi } from "vite-plus/test";

import { MODEL_VIEWER_REPLY_TIMEOUT_MS, ModelViewerBridge } from "./model-viewer-bridge";
import { modelByteBudget, type ModelViewerCommand } from "./model-viewer-protocol";

/** A page that records every command native injects, and says when the next one arrives. */
function page() {
  const commands: ModelViewerCommand[] = [];
  let waiting: (() => void) | null = null;
  const bridge = new ModelViewerBridge();
  bridge.attach((script) => {
    const json = /command\((.*)\);true;$/.exec(script)?.[1];
    if (json) commands.push(JSON.parse(json.replaceAll("\\u003c", "<")) as ModelViewerCommand);
    waiting?.();
  });
  const posted = () =>
    new Promise<void>((resolve) => {
      waiting = resolve;
    });
  return { bridge, commands, posted };
}

function reader(parts: ReadonlyArray<Uint8Array>) {
  let index = 0;
  const cancel = vi.fn(async () => undefined);
  return {
    cancel,
    read: async () =>
      index < parts.length
        ? { done: false, value: parts[index++] }
        : { done: true, value: undefined },
  };
}

describe("ModelViewerBridge", () => {
  it("sends the next chunk only once the page acknowledges the last", async () => {
    const { bridge, commands, posted } = page();
    const source = reader([new Uint8Array(300 * 1024)]);
    let next = posted();
    const sent = bridge.sendStream(
      "model:1",
      async () => source,
      modelByteBudget(MODEL_MAX_BYTES),
      new AbortController().signal,
    );
    await next;
    expect(commands.map((command) => command.type)).toEqual(["bytes"]);
    next = posted();
    bridge.receive({ type: "ack", stream: "model:1" });
    await next;
    expect(commands.map((command) => command.type)).toEqual(["bytes", "bytes"]);
    bridge.receive({ type: "ack", stream: "model:1" });
    await sent;
    expect(commands.at(-1)).toEqual({ type: "end", stream: "model:1", ok: true });
    expect(source.cancel).toHaveBeenCalled();
  });

  it("refuses a stream past the preview limit without ending it as complete", async () => {
    const { bridge, commands } = page();
    const oversized = {
      cancel: async () => undefined,
      read: async () => ({ done: false, value: new Uint8Array(MODEL_MAX_BYTES + 1) }),
    };
    await expect(
      bridge.sendStream(
        "model:2",
        async () => oversized,
        modelByteBudget(MODEL_MAX_BYTES),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ _tag: "ModelTransferTooLargeError" });
    expect(commands.some((command) => command.type === "end")).toBe(false);
  });

  it("stops a companion before its bytes cross once the model's companions pass their allowance", async () => {
    const { bridge, commands, posted } = page();
    const budget = modelByteBudget(400 * 1024);
    const chunk = posted();
    const first = bridge.sendStream(
      "companion:1",
      async () => reader([new Uint8Array(200 * 1024)]),
      budget,
      new AbortController().signal,
    );
    await chunk;
    bridge.receive({ type: "ack", stream: "companion:1" });
    await first;
    const second = reader([new Uint8Array(150 * 1024), new Uint8Array(150 * 1024)]);
    const sent = bridge.sendStream(
      "companion:2",
      async () => second,
      budget,
      new AbortController().signal,
    );
    await expect(sent).rejects.toMatchObject({ _tag: "ModelTransferTooLargeError" });
    expect(
      commands.filter((command) => command.type === "bytes" && command.stream === "companion:2"),
    ).toEqual([]);
    expect(second.cancel).toHaveBeenCalled();
  });

  it("stops waiting for an acknowledgement when the load is cancelled", async () => {
    const { bridge, posted } = page();
    const controller = new AbortController();
    const next = posted();
    const sent = bridge.sendStream(
      "model:3",
      async () => reader([new Uint8Array(8)]),
      modelByteBudget(MODEL_MAX_BYTES),
      controller.signal,
    );
    await next;
    controller.abort(new Error("cancelled"));
    await expect(sent).rejects.toThrow("cancelled");
  });

  it("pairs a capture with its own reply, and gives up on a silent page", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, commands } = page();
      const first = bridge.capture([{ number: 1, point: [0, 0, 0], normal: [0, 1, 0] }]);
      const second = bridge.capture([]);
      const [, request] = commands as [unknown, Extract<ModelViewerCommand, { type: "capture" }>];
      const image = { dataUrl: "data:image/png;base64,AAAA", width: 1, height: 1 };
      const view = { position: [1, 1, 1], target: [0, 0, 0] } as const;
      bridge.receive({ type: "captured", requestId: request.requestId, capture: image, view });
      await expect(second).resolves.toEqual({ image, view });
      vi.advanceTimersByTime(MODEL_VIEWER_REPLY_TIMEOUT_MS);
      await expect(first).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
