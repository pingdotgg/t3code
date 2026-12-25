// oxlint-disable effecttsgo/node-builtin-import -- A worker keeps the decoding off the event loop.
import * as NodeFSP from "node:fs/promises";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { rawAsset } from "../rawAsset.ts";
import type { ResolvedAsset } from "./AssetAccess.ts";

async function render(asset: ResolvedAsset): Promise<ResolvedAsset> {
  if (asset.kind === "source-control-media") return asset;
  const png =
    asset.kind === "bytes" ? asset.bytes : await NodeFSP.readFile(asset.file?.handle ?? asset.path);
  const worker = new NodeWorkerThreads.Worker(rawAsset("assets/previewPng.raw.cjs"), {
    eval: true,
    workerData: { png, serverUrl: import.meta.url },
  });
  const bytes = await new Promise<Uint8Array>((resolve, reject) => {
    worker.once("message", resolve).once("error", reject);
  });
  return { kind: "bytes", bytes, mimeType: "image/webp" };
}

// A decoded screenshot takes over 100 MB.
const oneAtATime = Semaphore.makeUnsafe(1);

export const previewPng = (asset: ResolvedAsset) =>
  oneAtATime.withPermits(1)(Effect.promise(() => render(asset).catch(() => asset)));
