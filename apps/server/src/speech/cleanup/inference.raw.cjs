// oxlint-disable unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
(async () => {
  const { parentPort, workerData } = await import("node:worker_threads");
  const { createRequire } = await import("node:module");
  let session, ort;
  try {
    ort = createRequire(workerData.baseUrl)("onnxruntime-node");
    ort.env.logLevel = "error";
    session = await ort.InferenceSession.create(workerData.modelPath, {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      // x64 CPUs without VNNI overflow on int8 weights, and every score comes back near zero.
      extra: { session: { x64quantprecision: "1" } },
    });
  } catch (error) {
    parentPort.postMessage({ type: "failed", error: String(error?.message ?? error) });
    return;
  }
  parentPort.postMessage({
    type: "ready",
    inputs: session.inputNames,
    outputs: session.outputNames,
  });
  parentPort.on("message", async ({ id, ids }) => {
    try {
      const length = ids.length;
      const input = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, length]);
      const mask = new ort.Tensor("int64", new BigInt64Array(length).fill(1n), [1, length]);
      const out = await session.run({ input_ids: input, attention_mask: mask });
      const heads = workerData.outputs.map((name) => {
        const tensor = out[name];
        if (!tensor || tensor.type !== "float32") throw new Error("missing output " + name);
        return { dims: Array.from(tensor.dims, Number), data: tensor.data.slice() };
      });
      parentPort.postMessage(
        { type: "heads", id, heads },
        heads.map((head) => head.data.buffer),
      );
    } catch (error) {
      parentPort.postMessage({ type: "error", id, error: String(error?.message ?? error) });
    }
  });
})();
