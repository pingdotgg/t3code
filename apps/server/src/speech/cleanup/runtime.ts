// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- the ONNX worker thread and its deadlines live outside the Effect runtime, like native.ts.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { provisionIslandModule } from "@t3tools/shared/islandDeps";

import { atomize, modelWords } from "./atoms.ts";
import { type Bpe, loadBpe, type Window } from "./bpe.ts";
import { type Asr, type Config, OUTPUTS, parseConfig, WIDTHS } from "./config.ts";
import { decodeLine, type Logits } from "./decode.ts";
import { ProtectedTerms } from "./safety.ts";
import { splitWhitespace } from "./text.ts";

export const TOKENIZER = "tokenizer.json";
export const RUNTIME = "runtime.json";
export const MODEL = "cleanup_tagger_v3.int8.onnx";

// The model's capacity on ONNX Runtime, as the reference uses outside Core ML.
const MAX_TOKENS = 256;
const OVERLAP_ATOMS = 16;
const WARM_MS = 350;
const PER_WINDOW_MS = 250;
const MAX_WAIT_MS = 1_000;
const STALLED_MS = 10_000;

// Inference runs on its own thread so a 100 ms window never blocks the server's event loop.
// The entry is inline so the packaged CLI needs no separate worker artifact.
const workerEntry = `(async () => {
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
  parentPort.postMessage({ type: "ready", inputs: session.inputNames, outputs: session.outputNames });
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
      parentPort.postMessage({ type: "heads", id, heads }, heads.map((head) => head.data.buffer));
    } catch (error) {
      parentPort.postMessage({ type: "error", id, error: String(error?.message ?? error) });
    }
  });
})();`;

type Head = { readonly dims: ReadonlyArray<number>; readonly data: Float32Array };
type WorkerReply =
  | { readonly type: "ready"; readonly inputs: unknown; readonly outputs: unknown }
  | { readonly type: "failed"; readonly error: string }
  | { readonly type: "heads"; readonly id: number; readonly heads: ReadonlyArray<Head> }
  | { readonly type: "error"; readonly id: number; readonly error: string };

const PREFIXES = [
  "<asr:qwen3>",
  "<asr:parakeet>",
  "<asr:apple>",
  "<style:prose>",
  "<style:casual>",
] as const;

export type CleanupTagger = {
  /** Cleaned text, or undefined when any line fails or the deadline passes. */
  readonly clean: (
    text: string,
    options: {
      readonly asr: Asr;
      readonly terms: ReadonlyArray<string>;
      readonly deadline?: number;
    },
  ) => Promise<string | undefined>;
  readonly dispose: () => Promise<void>;
};

/** How long a warm tagger may take: 350 ms, 250 ms per further window, at most one second. */
const warmBudgetMs = (windows: number) =>
  Math.min(WARM_MS + PER_WINDOW_MS * Math.max(windows - 1, 0), MAX_WAIT_MS);
export const LOADING_BUDGET_MS = MAX_WAIT_MS;

const isFiniteHead = (head: Head, length: number, width: number) =>
  head.dims.length === 3 &&
  head.dims[0] === 1 &&
  head.dims[1] === length &&
  head.dims[2] === width &&
  head.data.length === length * width &&
  head.data.every(Number.isFinite);

/** Loads tokenizer, runtime config and the ONNX model from an installed bundle folder. */
export async function loadCleanupTagger(
  folder: string,
  baseUrl: string,
  lifetime: { readonly signal?: AbortSignal; readonly onExit?: () => void } = {},
): Promise<CleanupTagger> {
  const [tokenizerJson, runtimeJson] = await Promise.all([
    NodeFSP.readFile(NodePath.join(folder, TOKENIZER), "utf8"),
    NodeFSP.readFile(NodePath.join(folder, RUNTIME), "utf8"),
  ]);
  const config: Config = parseConfig(runtimeJson);
  const bpe: Bpe = loadBpe(tokenizerJson);
  const prefixIds = new Map<string, number>();
  if (config.prefixTokens)
    for (const token of PREFIXES) {
      const id = bpe.prefixId(token);
      if (id === undefined) throw new Error(`cleanup tokenizer lacks ${token}`);
      prefixIds.set(token, id);
    }
  lifetime.signal?.throwIfAborted();
  provisionIslandModule("onnxruntime-node");

  const worker = new NodeWorkerThreads.Worker(workerEntry, {
    eval: true,
    workerData: { baseUrl, modelPath: NodePath.join(folder, MODEL), outputs: OUTPUTS },
  });
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<ReadonlyArray<Head>>>>();
  let nextId = 0;
  let stopped: Error | undefined;
  const ready = Promise.withResolvers<void>();
  const stop = (error: Error) => {
    stopped ??= error;
    ready.reject(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  worker.on("error", stop);
  worker.on("exit", (code) => {
    stop(new Error(`cleanup worker exited (${code})`));
    lifetime.onExit?.();
  });
  worker.on("message", (reply: WorkerReply) => {
    if (reply.type === "ready") {
      const inputs = Array.isArray(reply.inputs) ? reply.inputs : [];
      const outputs = Array.isArray(reply.outputs) ? reply.outputs : [];
      if (
        !["input_ids", "attention_mask"].every((name) => inputs.includes(name)) ||
        !OUTPUTS.every((name) => outputs.includes(name))
      )
        stop(new Error("cleanup model inputs or outputs do not match the contract"));
      else ready.resolve();
    } else if (reply.type === "failed") {
      stop(new Error(reply.error));
    } else {
      const request = pending.get(reply.id);
      pending.delete(reply.id);
      if (reply.type === "heads") request?.resolve(reply.heads);
      else request?.reject(new Error(reply.error));
    }
  });
  // After the listeners: subscribing to messages refs the worker again.
  worker.unref();
  const dispose = async () => {
    stop(new Error("cleanup tagger released"));
    await worker.terminate();
  };
  lifetime.signal?.addEventListener("abort", () => void dispose(), { once: true });
  // A window still running past its deadline blocks new ones instead of queueing them; a
  // worker stuck that long is stopped so the next dictation loads a fresh one.
  let busySince = 0;
  const run = (ids: ReadonlyArray<number>) => {
    if (stopped) return Promise.reject(stopped);
    if (pending.size > 0) {
      if (Date.now() - busySince > STALLED_MS) void dispose();
      return Promise.reject(new Error("cleanup worker busy"));
    }
    busySince = Date.now();
    const id = nextId++;
    const request = Promise.withResolvers<ReadonlyArray<Head>>();
    pending.set(id, request);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread has no origin.
    worker.postMessage({ id, ids });
    return request.promise;
  };

  const encodeLine = (words: ReadonlyArray<string>, prefix: ReadonlyArray<number>) =>
    bpe.overlapping(words, Math.min(config.maxSeqLen, MAX_TOKENS), prefix, OVERLAP_ATOMS);

  const scoreLine = async (windows: ReadonlyArray<Window>, deadline: number) => {
    const length = windows.at(-1)?.end ?? 0;
    const logits: Logits[] = Array.from({ length });
    const margins = Array.from({ length }, () => 0);
    for (const window of windows) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("cleanup deadline expired");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const heads = await Promise.race([
        run(window.inputIds),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("cleanup deadline expired")), remaining);
        }),
      ]).finally(() => clearTimeout(timer));
      const windowLength = window.inputIds.length;
      if (
        heads.length !== 5 ||
        heads.some((head, h) => !isFiniteHead(head, windowLength, WIDTHS[h]!))
      )
        throw new Error("cleanup head dimensions or values are invalid");
      const row = (h: number, at: number) =>
        heads[h]!.data.subarray(at * WIDTHS[h]!, (at + 1) * WIDTHS[h]!);
      window.first.forEach((at, local) => {
        const i = window.start + local;
        // The score furthest from either window edge wins; ties keep the earlier window.
        const margin = Math.min(local, window.first.length - 1 - local) + 1;
        if (margin <= margins[i]!) return;
        margins[i] = margin;
        logits[i] = {
          action: row(0, at),
          left: row(1, at),
          right: row(2, at),
          case: row(3, at),
          span: row(4, at),
        };
      });
    }
    if (margins.includes(0)) throw new Error("cleanup atom without scores");
    return logits;
  };

  const prefixFor = (asr: Asr) =>
    config.prefixTokens ? [prefixIds.get(`<asr:${asr}>`)!, prefixIds.get("<style:prose>")!] : [];

  const startupDeadline = Date.now() + 30_000;
  const startupTimer = setTimeout(
    () => stop(new Error("cleanup worker startup timed out")),
    30_000,
  );
  try {
    await ready.promise;
    // A first run warms the graph so the first dictation meets its deadline.
    await scoreLine(
      encodeLine(modelWords(atomize("Warm up the cleanup model.")), prefixFor("qwen3")),
      startupDeadline,
    );
  } catch (error) {
    // A stuck native initializer can also delay termination. Release the waiting callers now.
    void dispose().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(startupTimer);
  }

  return {
    clean: async (text, { asr, terms, deadline }) => {
      const started = Date.now();
      if (deadline !== undefined && started >= deadline) return undefined;
      const lines = text.split("\n");
      if (lines.every((line) => splitWhitespace(line).length === 0)) return text;
      const prefix = prefixFor(asr);
      const atomsByLine = lines.map(atomize);
      try {
        const windows = atomsByLine.map((atoms) => encodeLine(modelWords(atoms), prefix));
        const count = windows.reduce((total, line) => total + line.length, 0);
        const until = deadline ?? started + warmBudgetMs(count);
        if (Date.now() >= until) return undefined;
        const protectedTerms = new ProtectedTerms(terms);
        const cleaned: string[] = [];
        for (const [index, atoms] of atomsByLine.entries()) {
          if (atoms.items.length === 0) {
            cleaned.push(lines[index]!);
            continue;
          }
          const logits = await scoreLine(windows[index]!, until);
          cleaned.push(decodeLine(atoms, logits, config, asr, protectedTerms).text);
        }
        const result = cleaned.join("\n");
        return Date.now() < until ? result : undefined;
      } catch {
        return undefined;
      }
    },
    dispose,
  };
}
