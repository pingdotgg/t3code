// oxlint-disable effecttsgo/node-builtin-import -- Creates an executable fake ffmpeg shim in a temp dir so CI tests do not require libx264.
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as ServerConfig from "../config.ts";
import * as SurfaceMediaHub from "./SurfaceMediaHub.ts";
import * as SurfaceProofRecorder from "./SurfaceProofRecorder.ts";

function makeTinyPng(r: number, g: number, b: number, width = 8, height = 8): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array) => {
    let crc = 0xffffffff;
    for (const byte of buf) {
      crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(Buffer.from(type, "ascii"), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = r;
      raw[row + 1 + x * 3 + 1] = g;
      raw[row + 1 + x * 3 + 2] = b;
    }
  }
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const idat = chunk("IDAT", NodeZlib.deflateSync(raw));
  return Buffer.concat([sig, chunk("IHDR", ihdr), idat, chunk("IEND", new Uint8Array(0))]);
}

function installFakeFfmpeg(encoder = "libx264"): {
  readonly dir: string;
  readonly prev: string | undefined;
} {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fake-ffmpeg-"));
  const bin = NodePath.join(dir, "fake-ffmpeg.mjs");
  NodeFS.writeFileSync(
    bin,
    `#!${process.execPath}
import fs from "node:fs";
if (process.argv.includes("-encoders")) {
  console.log(" V....D ${encoder} H.264");
  process.exit(0);
}
const out = process.argv[process.argv.length - 1];
const iIdx = process.argv.indexOf("-i");
const concat = iIdx >= 0 ? fs.readFileSync(process.argv[iIdx + 1], "utf8") : "";
fs.writeFileSync(out, Buffer.from("FAKE_MP4:" + concat));
`,
    { mode: 0o755 },
  );
  const prev = process.env.SERVE_EMU_FFMPEG;
  process.env.SERVE_EMU_FFMPEG = bin;
  return { dir, prev };
}

function restoreFakeFfmpeg(state: { readonly dir: string; readonly prev: string | undefined }) {
  if (state.prev === undefined) delete process.env.SERVE_EMU_FFMPEG;
  else process.env.SERVE_EMU_FFMPEG = state.prev;
  NodeFS.rmSync(state.dir, { recursive: true, force: true });
}

const withFakeFfmpeg = <A, E, R>(effect: Effect.Effect<A, E, R>, encoder?: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() => installFakeFfmpeg(encoder)),
    () => effect,
    (state) => Effect.sync(() => restoreFakeFfmpeg(state)),
  );

const testLayer = SurfaceProofRecorder.layer.pipe(
  Layer.provideMerge(SurfaceMediaHub.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-proof-rec-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

describe("SurfaceProofRecorder", () => {
  it.layer(testLayer)("records MediaHub frames, enforces allowFrame, and cleans up", (it) => {
    it.effect("declines an unusable encoder before watching and allows retry", () =>
      Effect.gen(function* () {
        const hub = yield* SurfaceMediaHub.SurfaceMediaHub;
        const recorder = yield* SurfaceProofRecorder.SurfaceProofRecorder;
        const streamId = "computer:local";
        const key = "computer:retry";
        const start = recorder.startMediaHub({
          key,
          streamId,
          threadId: ThreadId.make("retry"),
          surface: "computer",
        });
        const failure = yield* withFakeFfmpeg(Effect.flip(start), "libx264rgb");
        expect(failure.code).toBe("encode_failed");
        expect(failure.message).toContain("libx264");
        expect(yield* recorder.hasActive(key)).toBe(false);
        expect(yield* hub.subscriberCount(streamId)).toBe(0);
        yield* withFakeFfmpeg(
          Effect.gen(function* () {
            const pending = yield* start.pipe(
              Effect.flip,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* recorder.abortThread(ThreadId.make("retry"));
            expect((yield* Fiber.join(pending)).code).toBe("not_active");
            expect(yield* hub.subscriberCount(streamId)).toBe(0);
            yield* start;
          }),
        );
        expect(yield* hub.subscriberCount(streamId)).toBe(1);
        yield* recorder.abort(key);
      }),
    );

    it.effect("gates frames with allowFrame, tracks checkpoints, encodes mp4, and cleans up", () =>
      withFakeFfmpeg(
        Effect.gen(function* () {
          const hub = yield* SurfaceMediaHub.SurfaceMediaHub;
          const recorder = yield* SurfaceProofRecorder.SurfaceProofRecorder;
          const threadId = ThreadId.make("thread-proof-1");
          const streamId = "computer:local";
          let phase: "blocked" | "record" | "sentinel" = "blocked";
          let cleaned = false;
          const frame1Accepted = yield* Deferred.make<void>();
          const recorded = yield* Deferred.make<void>();
          const frameConfig = {
            version: 1 as const,
            surface: "computer" as const,
            streamId,
            codec: "png" as const,
            mimeType: "image/png",
            width: 8,
            height: 8,
          };

          yield* hub.publishImageFrame(streamId, frameConfig, makeTinyPng(20, 120, 220));

          yield* recorder.startMediaHub({
            key: `computer:${threadId}`,
            threadId,
            surface: "computer",
            streamId,
            title: "Obsidian note edit",
            allowFrame: () =>
              Effect.gen(function* () {
                if (phase === "record") {
                  phase = "sentinel";
                  yield* Deferred.succeed(frame1Accepted, undefined);
                  return true;
                }
                if (phase === "sentinel") {
                  // Stream.runForEach is sequential, so reaching this frame proves the recorded frame completed.
                  yield* Deferred.succeed(recorded, undefined);
                }
                return false;
              }),
            onStopCleanup: () =>
              Effect.sync(() => {
                cleaned = true;
              }),
          });

          // Publish one allowed frame, wait until pulled, then publish a sentinel that fires after frame 1 finishes writing.
          phase = "record";
          yield* hub.publishImageFrame(streamId, frameConfig, makeTinyPng(220, 80, 40));
          yield* Deferred.await(frame1Accepted);
          yield* hub.publishImageFrame(streamId, frameConfig, makeTinyPng(40, 180, 90));
          yield* Deferred.await(recorded);

          const cp = yield* recorder.checkpoint({
            key: `computer:${threadId}`,
            title: "Saved note",
            status: "passed",
          });
          expect(cp.offsetMs).toBeGreaterThanOrEqual(0);
          expect(cp.checkpointCount).toBe(1);

          const stopped = yield* recorder.stop({ key: `computer:${threadId}` });
          expect(cleaned).toBe(true);
          expect(stopped.mimeType).toBe("video/mp4");
          expect(stopped.sizeBytes).toBeGreaterThan(0);
          expect(stopped.recordingProof?.surface).toBe("computer");
          expect(stopped.recordingProof?.title).toBe("Obsidian note edit");
          expect(stopped.recordingProof?.checkpoints).toHaveLength(1);
          const fs = yield* FileSystem.FileSystem;
          const payload = yield* fs.readFileString(stopped.path);
          // Only the single allowed frame (f_00000.png) was recorded; the blocked handoff frame was dropped.
          expect(payload).toContain("f_00000.png");
          expect(payload).not.toContain("f_00001.png");
        }),
      ),
    );

    it.effect(
      "a slow first picture does not shift later pictures away from their checkpoints",
      () =>
        withFakeFfmpeg(
          Effect.gen(function* () {
            const recorder = yield* SurfaceProofRecorder.SurfaceProofRecorder;
            const key = "device:slow";
            let picture: Uint8Array | null = null;
            yield* recorder.startPolling({
              key,
              threadId: ThreadId.make("slow"),
              surface: "device",
              intervalMs: 30_000,
              captureFrame: () => Effect.sync(() => picture),
            });
            yield* TestClock.adjust("2 seconds");
            picture = makeTinyPng(255, 0, 0);
            yield* recorder.checkpoint({ key, title: "First page" });
            yield* TestClock.adjust("1 second");
            picture = makeTinyPng(0, 0, 255);
            const changed = yield* recorder.checkpoint({ key, title: "Second page" });
            yield* TestClock.adjust("1 second");
            const video = yield* recorder.stop({ key });
            const fs = yield* FileSystem.FileSystem;
            const manifest = yield* fs.readFileString(video.path);
            const holds = Array.from(
              manifest.matchAll(/duration ([\d.]+)/g),
              ([, seconds]) => Number(seconds) * 1000,
            );
            expect(holds).toEqual([3000, 1000]);
            expect(changed.offsetMs).toBe(holds[0]);
            expect(video.durationMs).toBe(4000);
          }),
        ),
    );

    it.effect("polls device frames and cleans up via abortThread", () =>
      Effect.gen(function* () {
        const recorder = yield* SurfaceProofRecorder.SurfaceProofRecorder;
        const threadId = ThreadId.make("thread-proof-2");
        const key = `device:${threadId}:local:sim-1`;
        let calls = 0;
        let cleaned = false;

        yield* withFakeFfmpeg(
          recorder.startPolling({
            key,
            threadId,
            surface: "device",
            title: "iOS onboarding",
            intervalMs: 500,
            captureFrame: () =>
              Effect.sync(() => {
                calls += 1;
                return makeTinyPng(40, 200, 90);
              }),
            onStopCleanup: () =>
              Effect.sync(() => {
                cleaned = true;
              }),
          }),
        );

        expect(calls).toBeGreaterThanOrEqual(1);
        expect(yield* recorder.hasActive(key)).toBe(true);
        expect(yield* recorder.findKeyByPrefix(`device:${threadId}:`)).toBe(key);

        yield* recorder.abortThread(threadId);
        expect(cleaned).toBe(true);
        expect(yield* recorder.hasActive(key)).toBe(false);
      }),
    );
  });
});
