import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { studioApp } from "@t3tools/contracts/studio";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as NodeZlib from "node:zlib";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as StudioBundles from "./StudioBundles.ts";

const APP = studioApp("photocraft");
const TOP = `photocraft-web-${APP.version}/`;

/** A STORE-method zip; directory entries end in `/` and carry no data. */
const makeZip = (entries: ReadonlyArray<{ readonly name: string; readonly data?: string }>) => {
  const records: Array<Buffer> = [];
  const directory: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data ?? "");
    const crc = NodeZlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    records.push(local, name, data);
    directory.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, centralDirectory, end]);
};

const goodBundle = makeZip([
  { name: TOP },
  { name: `${TOP}index.html`, data: "<html></html>" },
  { name: `${TOP}assets/` },
  { name: `${TOP}assets/app.wasm`, data: "wasm" },
]);

const makeHarness = Effect.fn("test.makeStudioBundles")(function* (
  options: {
    readonly archive?: Buffer;
    readonly studioEnabled?: boolean;
    /** Held open until the returned gate is completed, to interrupt a download in flight. */
    readonly holdFirstDownload?: boolean;
  } = {},
) {
  const requests: Array<string> = [];
  const firstRequest = yield* Deferred.make<void>();
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request.url);
      if (options.holdFirstDownload && requests.length === 1) {
        yield* Deferred.succeed(firstRequest, undefined);
        return yield* Effect.never;
      }
      const response = HttpClientResponse.fromWeb(request, new Response(null));
      const archive = options.archive ?? goodBundle;
      return Object.defineProperty(response, "stream", {
        value: Stream.make(archive.subarray(0, 40), archive.subarray(40)),
      });
    }),
  );
  const context = yield* Layer.build(
    StudioBundles.layer.pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-studio-test-" })),
      Layer.provide(ServerSettings.layerTest({ studioEnabled: options.studioEnabled ?? true })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provide(
        Layer.succeed(HostProcess.Environment, {
          T3CODE_STUDIO_MIRROR_URL: "https://mirror.test/",
        }),
      ),
    ),
  );
  const bundles = Context.get(context, StudioBundles.StudioBundles);
  const config = Context.get(context, ServerConfig.ServerConfig);
  const path = yield* Path.Path;
  const appDirectory = path.join(config.stateDir, "studio", APP.id);
  return { bundles, requests, firstRequest, appDirectory };
});

it.layer(NodeServices.layer)("StudioBundles", (it) => {
  it.effect("installs the pinned build once and serves only its files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { bundles, requests, appDirectory } = yield* makeHarness();
      yield* fs.makeDirectory(path.join(appDirectory, "0.0.1"), { recursive: true });

      yield* Effect.all([bundles.install(APP.id), bundles.install(APP.id)], {
        concurrency: "unbounded",
      });
      yield* bundles.install(APP.id);

      expect(requests).toEqual([
        `https://mirror.test/photocraft-v${APP.version}/photocraft-web-${APP.version}.zip`,
      ]);
      expect(yield* bundles.isInstalled(APP.id)).toBe(true);
      expect(yield* fs.readDirectory(appDirectory)).toEqual([APP.version]);
      const resolve = (version: string, relativePath: string) =>
        bundles.resolveFile({ appId: APP.id, version, relativePath });
      const wasm = yield* resolve(APP.version, "assets/app.wasm");
      expect(wasm).toBe(path.join(appDirectory, APP.version, "assets", "app.wasm"));
      expect(yield* fs.readFileString(wasm!)).toBe("wasm");
      expect(yield* resolve("0.0.1", "index.html")).toBeUndefined();
      expect(yield* resolve(APP.version, ".studio-installed")).toBeUndefined();
      expect(yield* resolve(APP.version, "assets")).toBeUndefined();
      expect(yield* resolve(APP.version, "../photocraft/index.html")).toBeUndefined();
      expect(yield* resolve(APP.version, "missing.js")).toBeUndefined();
    }),
  );

  it.effect.each([
    { name: "a parent-directory entry", entries: [{ name: `${TOP}../escape`, data: "x" }] },
    { name: "an absolute entry", entries: [{ name: "/tmp/escape", data: "x" }] },
    { name: "a backslash entry", entries: [{ name: `${TOP}..\\escape`, data: "x" }] },
    { name: "a second top folder", entries: [{ name: "other/escape", data: "x" }] },
    { name: "a file at the top level", entries: [{ name: "escape", data: "x" }] },
  ])("rejects an archive with $name and installs nothing", (testCase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { bundles, appDirectory } = yield* makeHarness({
        archive: makeZip([
          { name: `${TOP}index.html`, data: "<html></html>" },
          ...testCase.entries,
        ]),
      });

      const error = yield* bundles.install(APP.id).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "StudioInstallError", stage: "unpack" });
      expect(yield* fs.readDirectory(appDirectory)).toEqual([]);
      expect(yield* fs.exists(path.join(path.dirname(appDirectory), "escape"))).toBe(false);
      expect(yield* bundles.isInstalled(APP.id)).toBe(false);
    }),
  );

  it.effect("rejects a build without index.html", () =>
    Effect.gen(function* () {
      const { bundles } = yield* makeHarness({
        archive: makeZip([{ name: `${TOP}app.js`, data: "x" }]),
      });

      const error = yield* bundles.install(APP.id).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "StudioInstallError", stage: "unpack" });
      expect(yield* bundles.isInstalled(APP.id)).toBe(false);
    }),
  );

  it.effect("installs again after an interrupted download", () =>
    Effect.gen(function* () {
      const { bundles, requests, firstRequest } = yield* makeHarness({ holdFirstDownload: true });
      const first = yield* bundles.install(APP.id).pipe(Effect.forkChild);
      yield* Deferred.await(firstRequest);
      yield* Fiber.interrupt(first);

      yield* bundles.install(APP.id);

      expect(requests).toHaveLength(2);
      expect(yield* bundles.isInstalled(APP.id)).toBe(true);
    }),
  );

  it.effect("a caller waiting on an install that is interrupted installs it itself", () =>
    Effect.gen(function* () {
      const { bundles, requests, firstRequest } = yield* makeHarness({ holdFirstDownload: true });
      const first = yield* bundles.install(APP.id).pipe(Effect.forkChild);
      yield* Deferred.await(firstRequest);
      const waiter = yield* bundles.install(APP.id).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(first);

      yield* Fiber.join(waiter);

      expect(requests).toHaveLength(2);
      expect(yield* bundles.isInstalled(APP.id)).toBe(true);
    }),
  );

  it.effect("prepare keeps the install error as its cause", () =>
    Effect.gen(function* () {
      const { bundles } = yield* makeHarness({
        archive: makeZip([{ name: `${TOP}app.js`, data: "x" }]),
      });

      const error = yield* bundles.prepare(APP.id).pipe(Effect.flip);

      expect(error._tag).toBe("StudioError");
      expect(error.cause).toMatchObject({ _tag: "StudioInstallError", stage: "unpack" });
    }),
  );

  it.effect("prepare refuses while Studio is off", () =>
    Effect.gen(function* () {
      const { bundles, requests } = yield* makeHarness({ studioEnabled: false });

      const error = yield* bundles.prepare(APP.id).pipe(Effect.flip);

      expect(error._tag).toBe("StudioError");
      expect(requests).toEqual([]);
    }),
  );
});
