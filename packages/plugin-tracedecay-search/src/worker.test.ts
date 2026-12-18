// oxlint-disable-next-line effecttsgo/node-builtin-import -- Observe the signal execFile sends to the real child on interruption.
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { selectArtifact, type HostTarget } from "./artifacts.ts";
import { search } from "./operation.ts";
import { createSearchWorker, decodeReply, stageWorker } from "./worker.ts";

it("accepts only symbol text and projects one checkout's reply to relative locations", () => {
  const decodeQuery = Schema.decodeUnknownSync(search.input);
  expect(() => decodeQuery({ text: "main", worktreePath: "/other" })).toThrow();
  const symbol = { name: "main", kind: "function", path: "src/app.ts", startLine: 12 };
  const headCommit = "a".repeat(40);
  const index = {
    state: "partial",
    indexedCommit: headCommit,
    headCommit,
    changedFiles: 0,
    changedPaths: [],
  };
  const value = {
    index,
    operation: "search",
    checkoutPath: "/project",
    coverage: { state: "partial", filesIndexed: 3, resultLimitReached: false },
    matches: [{ symbol: { ...symbol, signature: "private code" } }],
  };
  const reply = JSON.stringify({ id: 1, value });
  expect(decodeReply(reply, "/project")).toEqual({
    symbols: [symbol],
    filesIndexed: 3,
    resultLimitReached: false,
  });
  expect(() => decodeReply(reply, "/other")).toThrow();
  for (const invalid of [
    { id: 2, value },
    { id: 1, value: { ...value, operation: "callers" } },
    { id: 1, value: { state: "unavailable" } },
    { id: 1, value: { ...value, index: { ...index, state: "stale" } } },
    { id: 1, value: { ...value, index: { ...index, headCommit: "b".repeat(40) } } },
    {
      id: 1,
      value: { ...value, index: { ...index, changedFiles: 1, changedPaths: [symbol.path] } },
    },
    { id: 1, value: { ...value, matches: [{ symbol: { ...symbol, path: "../other.ts" } }] } },
  ]) {
    expect(() => decodeReply(JSON.stringify(invalid), "/project")).toThrow();
  }
});

const identity = { pluginId: "tracedecay/workspace", releaseId: "tracedecay-v36" };
const resources = "resources/plugin/id-abc/release/id-def";
const darwin = { platform: "darwin", architecture: "arm64", libc: undefined, napi: 10 };
const linux = { platform: "linux", architecture: "x64", libc: "glibc", napi: 10 } as const;
const windows = { platform: "win32", architecture: "x64", libc: undefined, napi: 10 };
const expanded = Buffer.from("expanded addon");
const packed = NodeZlib.gzipSync(expanded);
const helper = Buffer.from(`
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";

if (process.env.T3_TRACEDECAY_TEST_SECRET) process.exit(1);
if (process.platform === "win32" && (!process.env.SystemRoot || !process.env.PATH)) process.exit(1);
execFileSync("git", ["--version"]);
if (readFileSync(new URL("./engine.node", import.meta.url), "utf8") !== "expanded addon") process.exit(1);
const [initial, request] = readFileSync(0, "utf8").trim().split("\\n").map(JSON.parse);
console.log(JSON.stringify({
  id: request.id,
  value: {
    operation: "search",
    checkoutPath: resolve(request.worktreePath ?? initial.project.workspaceRoot),
    coverage: { state: "partial", filesIndexed: 1, resultLimitReached: false },
    matches: [{ symbol: { name: request.input.projectCode.text, kind: "function", path: "src/main.ts", startLine: 1 } }],
  },
}));
`);

const placeholder = { size: 1, sha256: "0".repeat(64) };
function variant(
  host: HostTarget,
  inventorySha256: string,
  engine = placeholder,
  addon = placeholder,
  gzip = placeholder,
) {
  const { platform, architecture, libc } = host;
  const abi = { platforms: [platform], architectures: [architecture] };
  const resources = [
    {
      ...abi,
      ...engine,
      localId: "engine",
      kind: "node-worker",
      path: "engine.mjs",
      protocol: "query-v1",
    },
    { ...abi, ...addon, localId: "addon", kind: "data", path: "engine.node.gz", gzip },
  ];
  return {
    platform,
    architecture,
    libc,
    minNapi: 8,
    inventorySha256,
    release: { ...identity, projectWorkers: [{ localId: "project", resources }] },
  };
}

it("selects exactly one compatible target and rejects invalid companion metadata", () => {
  const mac = variant(darwin, "a".repeat(64));
  const gnu = variant(linux, "b".repeat(64));
  const win = variant(windows, "c".repeat(64));
  const manifest = { format: 1, ...identity, variants: [mac, gnu, win] };
  const encoded = JSON.stringify(manifest);
  expect(selectArtifact(encoded, darwin).inventorySha256).toBe(mac.inventorySha256);
  expect(selectArtifact(encoded, linux).inventorySha256).toBe(gnu.inventorySha256);
  expect(selectArtifact(encoded, windows).inventorySha256).toBe(win.inventorySha256);

  for (const host of [
    { ...linux, libc: undefined },
    { ...linux, architecture: "arm64" },
    { ...windows, libc: "glibc" as const },
    { ...darwin, napi: 7 },
  ]) {
    expect(() => selectArtifact(encoded, host)).toThrow();
  }
  for (const invalid of [
    { ...manifest, pluginId: "other/workspace" },
    { ...manifest, releaseId: "tracedecay-v35" },
    { ...manifest, variants: [mac, { ...mac, minNapi: 20 }] },
    { ...manifest, variants: [{ ...mac, minNapi: 7.5 }] },
    { ...manifest, variants: [{ ...mac, libc: "glibc" }] },
    { ...manifest, variants: [{ ...mac, inventorySha256: undefined }] },
  ]) {
    expect(() => selectArtifact(JSON.stringify(invalid), darwin)).toThrow();
  }
});

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const layers = Layer.merge(NodeServices.layer, NodeCrypto.layerDigest);

const writePackage = Effect.fn("writePackage")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const pin = (bytes: Uint8Array) =>
    digest
      .digestHex(Digest.sha256, bytes)
      .pipe(Effect.map((sha256) => ({ size: bytes.length, sha256 })));
  const target =
    [darwin, linux, windows].find((host) => host.platform === NodeProcess.platform) ?? linux;
  const engine = yield* pin(helper);
  const addon = yield* pin(packed);
  const gzip = yield* pin(expanded);
  const inventory = Buffer.from(
    encode({
      format: 1,
      ...identity,
      platforms: [target.platform],
      architectures: [target.architecture],
      targets: { resources },
      files: [
        { path: `${resources}/engine.mjs`, ...engine },
        { path: `${resources}/engine.node.gz`, ...addon },
      ],
    }),
  );
  const inventorySha256 = yield* digest.digestHex(Digest.sha256, inventory);
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-search-" });
  const installed = path.join(root, "plugin-artifacts", "installed", inventorySha256);
  const inventoryPath = path.join(installed, "inventory.json");
  const source = path.join(installed, "files", resources);
  const addonPath = path.join(source, "engine.node.gz");
  const manifestPath = path.join(root, "federation-artifacts.json");
  yield* fs.makeDirectory(source, { recursive: true });
  yield* fs.writeFile(inventoryPath, inventory);
  yield* fs.writeFile(path.join(source, "engine.mjs"), helper);
  yield* fs.writeFile(addonPath, packed);
  yield* fs.writeFileString(path.join(source, "engine.node"), "ignore this neighbor");
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
  vi.stubEnv("T3_TRACEDECAY_TEST_SECRET", "secret");
  vi.stubEnv("T3_TRACEDECAY_PACKAGE_DIR", root);
  const configure = Effect.fn("configure")(function* (expandedPin = gzip) {
    const manifest = Buffer.from(
      encode({
        format: 1,
        ...identity,
        variants: [variant(target, inventorySha256, engine, addon, expandedPin)],
      }),
    );
    yield* fs.writeFile(manifestPath, manifest);
    vi.stubEnv("T3_TRACEDECAY_PACKAGE_SHA256", (yield* pin(manifest)).sha256);
  });
  yield* configure();
  return { root, target, inventoryPath, manifestPath, addonPath, gzip, configure };
});

it.live("runs the pinned worker with the selected checkout and removes the private addon", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { root, target } = yield* writePackage();
    if (
      target.platform !== NodeProcess.platform ||
      target.architecture !== NodeProcess.arch ||
      (target.platform === "linux" &&
        !("glibcVersionRuntime" in (NodeProcess.report.getReport() as { header: object }).header))
    ) {
      expect(yield* Effect.flip(stageWorker())).toBe("unavailable");
      return;
    }
    const workspaceRoot = path.join(root, "workspace");
    const worktreePath = path.join(root, "other checkout");
    const directory = yield* Effect.scoped(
      Effect.gen(function* () {
        const staged = yield* stageWorker();
        expect([...(yield* fs.readDirectory(staged))].sort()).toEqual([
          "engine.mjs",
          "engine.node",
        ]);
        expect((yield* fs.stat(path.join(staged, "engine.node"))).mode & 0o222).toBe(0);
        const result = yield* createSearchWorker(staged)(
          "project",
          { workspaceRoot, worktreePath },
          "main",
        );
        expect(result).toEqual({
          symbols: [{ name: "main", kind: "function", path: "src/main.ts", startLine: 1 }],
          filesIndexed: 1,
          resultLimitReached: false,
        });
        return staged;
      }),
    );
    expect(yield* fs.exists(directory)).toBe(false);
  }).pipe(Effect.provide(layers)),
);

it.effect("refuses tampered metadata, compressed bytes and expanded bytes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { configure, gzip, manifestPath, inventoryPath, addonPath } = yield* writePackage();
    const reject = () => Effect.scoped(Effect.flip(stageWorker()));
    vi.stubEnv("T3_TRACEDECAY_PACKAGE_SHA256", undefined);
    expect(yield* reject()).toBe("unavailable");
    yield* configure({ ...gzip, size: gzip.size - 1 });
    expect(yield* reject()).toBe("unavailable");
    yield* configure({ ...gzip, sha256: placeholder.sha256 });
    expect(yield* reject()).toBe("unavailable");
    yield* configure();
    for (const file of [manifestPath, inventoryPath]) {
      const original = yield* fs.readFile(file);
      yield* fs.writeFile(file, Buffer.concat([original, Buffer.from(" ")]));
      expect(yield* reject()).toBe("unavailable");
      yield* fs.writeFile(file, original);
    }
    const archive = Buffer.from(packed);
    archive.writeUInt32LE(1, 4);
    expect(NodeZlib.gunzipSync(archive)).toEqual(expanded);
    yield* fs.writeFile(addonPath, archive);
    expect(yield* reject()).toBe("unavailable");
  }).pipe(Effect.provide(layers)),
);

it.live("admits one search at a time and releases the worker on interruption", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFile(path.join(directory, "engine.mjs"), helper);
    yield* fs.writeFile(path.join(directory, "engine.node"), expanded);
    const run = createSearchWorker(directory);
    const checkout = { workspaceRoot: directory, worktreePath: null };
    const query = Effect.match(run("project", checkout, "main"), {
      onFailure: (error) => error,
      onSuccess: () => "success",
    });
    const outcomes = yield* Effect.all([query, query], { concurrency: 2 }).pipe(
      Effect.provideService(Scheduler.MaxOpsBeforeYield, 2),
      Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
    );
    expect(outcomes.sort()).toEqual(["success", "unavailable"]);
    using kill = vi.spyOn(NodeChildProcess.ChildProcess.prototype, "kill");
    const pending = yield* Effect.forkChild(query, { startImmediately: true });
    yield* Fiber.interrupt(pending);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(yield* query).toBe("success");
  }).pipe(Effect.scoped, Effect.provide(layers)),
);
