import { describe, expect, it } from "vite-plus/test";

import {
  createModelByteSink,
  isModelTransferTooLargeError,
  modelByteBudget,
  modelTransferChunks,
  modelViewerEvent,
} from "./model-viewer-protocol";

const view = { position: [1, 2, 3], target: [0, 0, 0] };

function reader(parts: ReadonlyArray<Uint8Array>) {
  let index = 0;
  return {
    read: async () =>
      index < parts.length
        ? { done: false, value: parts[index++] }
        : { done: true, value: undefined },
  };
}

async function collect(chunks: AsyncGenerator<string>) {
  const out: string[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

describe("modelViewerEvent", () => {
  it("accepts the messages the page sends", () => {
    expect(modelViewerEvent(JSON.stringify({ type: "ready" }))).toEqual({ type: "ready" });
    expect(
      modelViewerEvent(JSON.stringify({ type: "companion", stream: "c:1", path: "a.bin" })),
    ).toEqual({ type: "companion", stream: "c:1", path: "a.bin" });
    const loaded = {
      type: "loaded",
      id: 3,
      revision: "abc",
      summary: {
        format: "stl",
        meshes: 1,
        triangles: 12,
        size: [10, 20, 30],
        millimetresPerUnit: 1,
      },
      view,
    };
    expect(modelViewerEvent(JSON.stringify(loaded))).toEqual(loaded);
    const captured = {
      type: "captured",
      requestId: 1,
      capture: { dataUrl: "data:image/png;base64,AAAA", width: 4, height: 4 },
      view,
    };
    expect(modelViewerEvent(JSON.stringify(captured))).toEqual(captured);
  });

  it("refuses anything else", () => {
    expect(modelViewerEvent("not json")).toBeNull();
    expect(modelViewerEvent(JSON.stringify({ type: "eval", code: "x" }))).toBeNull();
    expect(
      modelViewerEvent(JSON.stringify({ type: "failed", id: 1, code: "made-up-code" })),
    ).toBeNull();
    // A capture must be a PNG data URL, never a link the app would fetch.
    expect(
      modelViewerEvent(
        JSON.stringify({
          type: "captured",
          requestId: 1,
          capture: { dataUrl: "https://example.com/x.png", width: 1, height: 1 },
          view,
        }),
      ),
    ).toBeNull();
    expect(
      modelViewerEvent(JSON.stringify({ type: "pick", point: [0, "1", 0], normal: [0, 1, 0] })),
    ).toBeNull();
  });
});

describe("model byte transfer", () => {
  it("re-chunks a stream and reassembles it on the page", async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, index) => index);
    const chunks = await collect(
      modelTransferChunks(
        reader([bytes.subarray(0, 3), bytes.subarray(3)]),
        modelByteBudget(100),
        4,
      ),
    );
    expect(chunks).toHaveLength(3);
    const sink = createModelByteSink(modelByteBudget(100));
    for (const chunk of chunks) sink.push(chunk);
    expect(new Uint8Array(sink.bytes())).toEqual(bytes);
  });

  it("stops reading once the stream passes its limit", async () => {
    const error = await collect(
      modelTransferChunks(reader([new Uint8Array(6), new Uint8Array(6)]), modelByteBudget(10), 4),
    ).catch((cause: unknown) => cause);
    expect(isModelTransferTooLargeError(error)).toBe(true);
  });

  it("refuses bytes past the page's own limit", () => {
    const sink = createModelByteSink(modelByteBudget(4));
    sink.push(btoa("abc"));
    expect(() => sink.push(btoa("de"))).toThrow();
  });

  it("charges every companion of a model to one allowance, on both sides", async () => {
    const budget = modelByteBudget(10);
    await collect(modelTransferChunks(reader([new Uint8Array(6)]), budget, 4));
    // Each file fits on its own; together they pass the allowance before the excess is sent.
    const error = await collect(modelTransferChunks(reader([new Uint8Array(6)]), budget, 4)).catch(
      (cause: unknown) => cause,
    );
    expect(isModelTransferTooLargeError(error)).toBe(true);

    const page = modelByteBudget(10);
    createModelByteSink(page).push(btoa("abcdef"));
    expect(() => createModelByteSink(page).push(btoa("ghijkl"))).toThrow();
  });
});
