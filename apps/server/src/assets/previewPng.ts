// oxlint-disable effecttsgo/node-builtin-import -- A worker keeps the decoding off the event loop.
import * as NodeFSP from "node:fs/promises";
import * as NodeWorkerThreads from "node:worker_threads";

import { canShrinkPhoto } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { rawAsset } from "../rawAsset.ts";
import type { ResolvedAsset } from "./AssetAccess.ts";

async function render(asset: ResolvedAsset): Promise<ResolvedAsset> {
  if (asset.kind === "source-control-media") return asset;
  const png =
    asset.kind === "bytes" ? asset.bytes : await NodeFSP.readFile(asset.file?.handle ?? asset.path);
  if (!(await canShrinkPhoto("image/png", async () => png))) return asset;
  const worker = new NodeWorkerThreads.Worker(rawAsset("assets/previewPng.raw.cjs"), {
    eval: true,
    workerData: { png, serverUrl: import.meta.url },
  });
  const bytes = await new Promise<Uint8Array>((resolve, reject) => {
    worker.once("message", resolve).once("error", reject);
  }).finally(() => worker.terminate());
  return { kind: "bytes", bytes, mimeType: "image/webp" };
}

const oneAtATime = Semaphore.makeUnsafe(1).withPermits(1); // Decoded images can exceed 100 MB.
export const previewPng = (asset: ResolvedAsset) =>
  oneAtATime(Effect.uninterruptible(Effect.promise(() => render(asset).catch(() => asset))));
