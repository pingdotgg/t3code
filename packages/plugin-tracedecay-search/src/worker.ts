// oxlint-disable effecttsgo/node-builtin-import -- Format 1 shares Effect core only. This Node remote owns the native worker and its private staging directory.
import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeSea from "node:sea";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import type { FeatureCheckout } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  maxMetadataBytes,
  resourceDirectory,
  selectArtifact,
  isSha256,
  type HostTarget,
} from "./artifacts.ts";
import { limit, SymbolLocation } from "./operation.ts";

const legacyEngine = {
  size: 78676,
  sha256: "e39340eba5ed2663a54dc1a3211bdb98fa7b8662f75bb60e915680f5ce0afa78",
};
const legacyAddon = {
  size: 18347416,
  sha256: "01b3300c0e020b90244e16e05371003ddf8b7893afc39e6fcde56d026a584ce1",
  gzip: {
    size: 144516320,
    sha256: "8f9f3751bd2271fcce498eea0d51e830f54fd41f9c5b8252c08ed0d86cdbdaac",
  },
};

const unavailable = () => "unavailable" as const;
const encodeFrame = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

async function readVerified(path: string, maximum: number, sha256: string, signal: AbortSignal) {
  const info = await NodeFSP.lstat(path);
  if (!info.isFile() || info.size > maximum) throw new Error("Invalid artifact size or type");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const flags = NodeProcess.platform === "win32" ? O_RDONLY : O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  const file = await NodeFSP.open(path, flags);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.size !== info.size)
      throw new Error("Artifact changed during read");
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const bytes = buffer.subarray(0, offset);
    if (offset !== info.size || NodeCrypto.hash("sha256", bytes) !== sha256) {
      throw new Error("Invalid artifact digest or size");
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function hostTarget(): HostTarget {
  const { platform, arch, versions, report } = NodeProcess;
  const header =
    platform === "linux"
      ? (report.getReport() as { header: { glibcVersionRuntime?: string } }).header
      : undefined;
  return {
    platform,
    architecture: arch,
    libc: header?.glibcVersionRuntime ? "glibc" : undefined,
    napi: Number(versions.napi),
  };
}

async function resourcePins(signal: AbortSignal) {
  if (NodeSea.isSea()) throw new Error("A Node executable is required");
  const {
    T3_TRACEDECAY_PACKAGE_DIR: source,
    T3_TRACEDECAY_PACKAGE_SHA256: digest,
    T3_TRACEDECAY_V12_DIR: legacy,
  } = NodeProcess.env;
  if (source === undefined && digest === undefined) {
    if (
      !legacy ||
      !NodePath.isAbsolute(legacy) ||
      NodeProcess.platform !== "darwin" ||
      NodeProcess.arch !== "arm64"
    ) {
      throw new Error("Missing TraceDecay package");
    }
    return { source: legacy, engine: legacyEngine, addon: legacyAddon };
  }
  if (!source || !NodePath.isAbsolute(source) || !isSha256(digest)) {
    throw new Error("Missing TraceDecay package directory or pin");
  }
  const manifest = await readVerified(
    NodePath.join(source, "federation-artifacts.json"),
    maxMetadataBytes,
    digest,
    signal,
  );
  const artifact = selectArtifact(manifest.toString("utf8"), hostTarget());
  const installed = ["plugin-artifacts", "installed", artifact.inventorySha256];
  const inventory = await readVerified(
    NodePath.join(source, ...installed, "inventory.json"),
    maxMetadataBytes,
    artifact.inventorySha256,
    signal,
  );
  const resources = resourceDirectory(inventory.toString("utf8"), artifact);
  let directory = source;
  for (const part of [...installed, "files", ...resources.split("/")]) {
    directory = NodePath.join(directory, part);
    if (!(await NodeFSP.lstat(directory)).isDirectory())
      throw new Error("Invalid resource directory");
  }
  return { source: directory, engine: artifact.engine, addon: artifact.addon };
}

async function stageResources(directory: string, signal: AbortSignal) {
  const { source, engine, addon } = await resourcePins(signal);
  const helper = await readVerified(
    NodePath.join(source, "engine.mjs"),
    engine.size,
    engine.sha256,
    signal,
  );
  const packed = await readVerified(
    NodePath.join(source, "engine.node.gz"),
    addon.size,
    addon.sha256,
    signal,
  );
  if (helper.length !== engine.size || packed.length !== addon.size)
    throw new Error("Unexpected resource size");

  const hash = NodeCrypto.createHash("sha256");
  let size = 0;
  const verifyExpanded = new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > addon.gzip.size) {
        callback(new Error("Expanded addon exceeds its pinned size"));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await NodeStreamPromises.pipeline(
    NodeStream.Readable.from([packed]),
    NodeZlib.createGunzip(),
    verifyExpanded,
    NodeFS.createWriteStream(NodePath.join(directory, "engine.node"), { flags: "wx", mode: 0o400 }),
    { signal },
  );
  if (size !== addon.gzip.size || hash.digest("hex") !== addon.gzip.sha256)
    throw new Error("Invalid expanded addon");
  await NodeFSP.writeFile(NodePath.join(directory, "engine.mjs"), helper, {
    signal,
    flag: "wx",
    mode: 0o400,
  });
}

export const stageWorker = Effect.fn("TraceDecay.stageWorker")(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-symbol-search-")),
      catch: unavailable,
    }),
    (path) =>
      Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true, maxRetries: 3 })),
  );
  yield* Effect.callback<void, "unavailable">((resume, signal) => {
    const staged = stageResources(directory, signal).then(
      () => resume(Effect.void),
      () => resume(Effect.fail(unavailable())),
    );
    return Effect.promise(() => staged);
  });
  return directory;
});

const commit = Schema.NullOr(
  Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)),
);
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Literal(1),
      value: Schema.Struct({
        operation: Schema.Literal("search"),
        checkoutPath: Schema.String,
        matches: Schema.Array(Schema.Struct({ symbol: SymbolLocation })).check(
          Schema.isMaxLength(limit),
        ),
        index: Schema.optionalKey(
          Schema.Struct({
            state: Schema.Literal("partial"),
            indexedCommit: commit,
            headCommit: commit,
            changedFiles: Schema.Literal(0),
            changedPaths: Schema.Tuple([]),
          }),
        ),
        coverage: Schema.Struct({
          state: Schema.Literal("partial"),
          filesIndexed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
          resultLimitReached: Schema.Boolean,
        }),
      }),
    }),
  ),
);

export function decodeReply(stdout: string, checkoutPath: string) {
  const { value } = decode(stdout);
  if (value.checkoutPath !== checkoutPath) throw new Error("Mismatched checkout");
  if (value.index && value.index.indexedCommit !== value.index.headCommit)
    throw new Error("Stale search index");
  return {
    symbols: value.matches.map(({ symbol }) => symbol),
    filesIndexed: value.coverage.filesIndexed,
    resultLimitReached: value.coverage.resultLimitReached,
  };
}

function workerEnvironment() {
  if (NodeProcess.platform !== "win32") return { PATH: "/usr/bin:/bin" };
  const { SystemRoot, PATH } = NodeProcess.env;
  return { SystemRoot, PATH };
}

export function createSearchWorker(directory: string) {
  let busy = false;
  return Effect.fn("TraceDecay.search")(function* (
    projectId: string,
    checkout: FeatureCheckout,
    text: string,
  ) {
    const { workspaceRoot, worktreePath } = checkout;
    const checkoutPath = NodePath.resolve(worktreePath ?? workspaceRoot);
    const input =
      encodeFrame({ format: 1, project: { projectId, workspaceRoot } }) +
      "\n" +
      encodeFrame({
        id: 1,
        worktreePath,
        input: { projectCode: { operation: "search", text, limit } },
      }) +
      "\n";
    if (Buffer.byteLength(input) > 65_536) return yield* Effect.fail(unavailable());

    const stdout = yield* Effect.callback<string, "unavailable">((resume) => {
      // Effect can yield before entering the callback. Check and claim the slot in one turn.
      if (busy) return resume(Effect.fail(unavailable()));
      const closed = Promise.withResolvers<void>();
      let result: Effect.Effect<string, "unavailable"> = Effect.fail(unavailable());
      try {
        const child = NodeChildProcess.execFile(
          NodeProcess.execPath,
          [NodePath.join(directory, "engine.mjs")],
          {
            cwd: directory,
            env: workerEnvironment(),
            windowsHide: true,
            killSignal: "SIGKILL",
            timeout: 25_000,
            encoding: "buffer",
            maxBuffer: 65_536,
          },
          (error, output) => {
            if (!error && NodeBuffer.isUtf8(output))
              result = Effect.succeed(output.toString("utf8"));
          },
        );
        busy = true;
        // Windows holds engine.node open until the child exits.
        child.once("close", () => {
          busy = false;
          closed.resolve();
          resume(result);
        });
        child.stdin?.on("error", () => child.kill("SIGKILL"));
        child.stdin?.end(input);
        return Effect.promise(() => {
          // execFile uses killSignal for timeouts but aborting its signal can send SIGTERM.
          child.kill("SIGKILL");
          return closed.promise;
        });
      } catch {
        resume(Effect.fail(unavailable()));
      }
    });
    return yield* Effect.try({ try: () => decodeReply(stdout, checkoutPath), catch: unavailable });
  });
}
