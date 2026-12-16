#!/usr/bin/env node
// Builds and packages the server as a scriptc binary running in an embedded Node island, plus
// small native sibling workers the server prefers when they sit beside the executable.
// scriptc is an external beta compiler: pass its CLI JavaScript entrypoint with --scriptc-cli.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeModule from "node:module";
import * as NodeZlib from "node:zlib";

import * as HostProcess from "@t3tools/shared/HostProcess";

export class ScriptcIslandError extends Schema.TaggedError<ScriptcIslandError>()(
  "ScriptcIslandError",
  {
    stage: Schema.String,
    path: Schema.optional(Schema.String),
    exitCode: Schema.optional(Schema.Int),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `scriptc-island ${this.stage} failed${this.path === undefined ? "" : ` at ${this.path}`}${
      this.exitCode === undefined ? "" : ` with exit code ${this.exitCode}`
    }.`;
  }
}

const fail = (stage: string, path?: string) =>
  Effect.fail(new ScriptcIslandError({ stage, ...(path === undefined ? {} : { path }) }));

const serverDir = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(yield* path.fromFileUrl(new URL("..", import.meta.url)));
});

const run = Effect.fn("scriptcIsland.run")(function* (
  stage: string,
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env?: Record<string, string | undefined> },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: options.cwd,
          ...(options.env === undefined ? {} : { env: options.env, extendEnv: true }),
          stdout: "inherit",
          stderr: "inherit",
        }),
      );
      return Number(yield* child.exitCode);
    }),
  );
  if (exitCode !== 0) return yield* new ScriptcIslandError({ stage, exitCode });
});

const megabytes = Effect.fn("scriptcIsland.megabytes")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return `${(Number((yield* fs.stat(file)).size) / 1048576).toFixed(1)}MB`;
});

const scriptcCommand = (
  executablePath: string,
  scriptcCli: string,
  args: ReadonlyArray<string>,
): { readonly command: string; readonly args: ReadonlyArray<string> } =>
  /\.[cm]?js$/.test(scriptcCli)
    ? { command: executablePath, args: [scriptcCli, ...args] }
    : { command: scriptcCli, args };

/** Every file below `dir`, as paths relative to it, in a stable order. */
const listFiles = Effect.fn("scriptcIsland.listFiles")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<string> = [];
  for (const relative of (yield* fs.readDirectory(dir, { recursive: true })).sort()) {
    if ((yield* fs.stat(path.join(dir, relative))).type === "File") files.push(relative);
  }
  return files;
});

const removeMatching = Effect.fn("scriptcIsland.removeMatching")(function* (
  dir: string,
  matches: (name: string) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const relative of yield* listFiles(dir)) {
    if (matches(path.basename(relative))) yield* fs.remove(path.join(dir, relative));
  }
});

// Values built from literals; JSON.stringify cannot throw on them.
const toJson = (value: unknown) => JSON.stringify(value);

const defaultLibnode = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(
    path.dirname(yield* HostProcess.ExecutablePath),
    "../lib/node_modules/@scriptc/libnode-linux-x64-gnu",
  );
});

const scriptcCliFlag = Flag.String("scriptc-cli").pipe(
  Flag.withFallbackConfig(Config.String("SCRIPTC_CLI")),
  Flag.withDescription("The scriptc CLI JavaScript entrypoint (or SCRIPTC_CLI)."),
);
const scriptcLibnodeFlag = Flag.String("scriptc-libnode").pipe(
  Flag.withFallbackConfig(Config.String("SCRIPTC_LIBNODE")),
  Flag.withDescription(
    "The libnode pack to embed (or SCRIPTC_LIBNODE; defaults to the npm-global one).",
  ),
  Flag.optional,
);

// Each patch maps to a scriptc gap; remove it when upstream fixes it.
const WORKER_BUNDLE_PATCHES: ReadonlyArray<readonly [RegExp, string]> = [
  // Island module objects answer direct property access but not the descriptor copying
  // esbuild's __toESM interop performs; the island exports are usable directly.
  [/__toESM=\(mod,isNodeMode,target\)=>\([^)]*\)[^;]*;/, "__toESM=(mod,_nm,_t)=>mod;"],
  // Typed-array constructor prototypes are not materialized (vercel-labs/scriptc#5431); the
  // byteLength fallback already handles the missing descriptor.
  [
    /Object\.getOwnPropertyDescriptor\(Object\.getPrototypeOf\(Uint8Array\.prototype\),\s*"byteLength"\)/g,
    "undefined",
  ],
];

// esbuild erases `override`, and scriptc otherwise adopts noImplicitOverride from the project.
const islandTsconfig = (entry: string) =>
  toJson({
    compilerOptions: {
      strict: true,
      noImplicitOverride: false,
      target: "es2022",
      module: "commonjs",
      checkJs: true,
      allowJs: true,
    },
    include: [entry],
  });

/**
 * Bundles a worker entry with its heavy dependencies external (inlined, effect-heavy code hits the
 * compiler's inference limits), then compiles it. `outDir` must be inside apps/server: island
 * resolution walks up from the bundle for real node_modules.
 */
export const compileWorker = Effect.fn("scriptcIsland.compileWorker")(function* (input: {
  readonly entry: string;
  readonly outDir: string;
  readonly scriptcCli: string;
  readonly scriptcLibnode: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* serverDir;
  // Children run in other directories, so caller-relative paths are fixed here once.
  const outDir = path.resolve(input.outDir);
  const entry = path.resolve(input.entry);
  const scriptcCli = path.resolve(input.scriptcCli);
  const scriptcLibnode = path.resolve(input.scriptcLibnode);
  if (!outDir.startsWith(server)) {
    return yield* fail("worker out dir outside apps/server", outDir);
  }
  yield* fs.makeDirectory(outDir, { recursive: true });

  // effect's package carries sources, declarations and docs; only dist/**/*.js runs, and the
  // worker embeds every byte it extracts, so stage a runtime-only copy found first.
  const requireFromServer = NodeModule.createRequire(path.join(server, "package.json"));
  const effectPackage = requireFromServer.resolve("effect/package.json");
  const effectSource = path.dirname(effectPackage);
  const effectOut = path.join(outDir, "node_modules", "effect");
  yield* fs.makeDirectory(effectOut, { recursive: true });
  yield* fs.copyFile(effectPackage, path.join(effectOut, "package.json"));
  yield* fs.copy(path.join(effectSource, "dist"), path.join(effectOut, "dist"));
  yield* removeMatching(path.join(effectOut, "dist"), (name) => !name.endsWith(".js"));

  const requireFromWeb = NodeModule.createRequire(path.join(server, "../web/package.json"));
  const esbuild = NodeModule.createRequire(requireFromWeb.resolve("vite/package.json"))(
    "esbuild",
  ) as { build: (options: Record<string, unknown>) => Promise<unknown> };
  const bundle = path.join(outDir, "bundle.cjs");
  yield* Effect.tryPromise({
    try: () =>
      esbuild.build({
        entryPoints: [entry],
        bundle: true,
        outfile: bundle,
        platform: "node",
        format: "cjs",
        minifyWhitespace: true,
        external: ["@anthropic-ai/claude-agent-sdk", "effect", "@effect/*", "node:*"],
      }),
    catch: (cause) => new ScriptcIslandError({ stage: "worker bundle", path: entry, cause }),
  });
  let source = yield* fs.readFileString(bundle);
  for (const [pattern, replacement] of WORKER_BUNDLE_PATCHES) {
    source = source.replace(pattern, replacement);
  }
  yield* fs.writeFileString(bundle, source);
  yield* fs.writeFileString(path.join(outDir, "tsconfig.json"), islandTsconfig("bundle.cjs"));

  const output = path.join(outDir, `${path.basename(entry).replace(/\.[^.]*$/, "")}-native`);
  const compiler = scriptcCommand(yield* HostProcess.ExecutablePath, scriptcCli, [
    "build",
    "bundle.cjs",
    "--optimization=dev",
    "-o",
    output,
  ]);
  yield* run("worker compile", compiler.command, compiler.args, {
    cwd: outDir,
    env: { SCRIPTC_LIBNODE: scriptcLibnode },
  });
  yield* Effect.log(`native worker: ${output} (${yield* megabytes(output)})`);
  return output;
});

// Native externals embed in the island through literal entry requires.
const EMBED_PACKAGES = [
  "@ff-labs/fff-node",
  "ffi-rs",
  "koffi",
  "@koromix/koffi-linux-x64",
  "node-pty",
];
// Larger feature packages ship beside the binary and are unpacked into the island on first use;
// embedding them makes the compiler scan hundreds of megabytes it never lowers.
const RUNTIME_PACKAGES = [
  "@breezystack/lamejs",
  "transcribe-cpp",
  "@cursor/sdk",
  "zod",
  "playwright-core",
  "onnxruntime-node",
  "speech-rule-engine",
];
// Workers with only node builtins compile directly; the Claude worker needs compileWorker.
const NATIVE_WORKERS = {
  "peer-name-lookup": "src/peer/peer-name-lookup-worker.ts",
  "remove-worktree-contents": "src/vcs/remove-worktree-contents-worker.ts",
  "managed-chatgpt-token": "src/provider/managed-chatgpt-token-worker.ts",
  "acp-mcp-call": "src/mcp/acp-mcp-call-worker.ts",
  "document-text": "src/provider/document-text-worker.ts",
  "process-launcher": "src/process/processLauncherWorker.ts",
} as const;
const WORKER_NAMES = ["claude-history", ...Object.keys(NATIVE_WORKERS)] as const;
const PackageManifest = Schema.Struct({
  main: Schema.optional(Schema.String),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const ENTRY_GATE =
  "isEntrypoint({moduleUrl:import.meta.url,entryPath:process.argv[1],runtimeMain:import.meta.main})";
const SERVER_READY = "T3 Code server is ready.";

const packModule = Effect.fn("scriptcIsland.packModule")(function* (src: string, dest: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(src);
  const entries: Array<Record<string, unknown>> = [];
  const chunks: Array<Uint8Array> = [];
  let offset = 0;
  // Directories are recreated from file paths on unpack, so only files are recorded.
  for (const relative of yield* listFiles(root)) {
    const full = path.join(root, relative);
    const data = yield* fs.readFile(full);
    const mode = (yield* fs.stat(full)).mode & 0o777;
    entries.push({
      p: relative.split(path.sep).join("/"),
      t: "f",
      m: mode,
      o: offset,
      s: data.length,
    });
    chunks.push(data);
    offset += data.length;
  }
  const manifest = Buffer.from(toJson(entries));
  const header = Buffer.alloc(12);
  header.write("T3PACK01", 0, "utf8");
  header.writeUInt32LE(manifest.length, 8);
  yield* fs.writeFile(
    dest,
    NodeZlib.zstdCompressSync(Buffer.concat([header, manifest, ...chunks]), {
      params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 19 },
    }),
  );
});

const build = Effect.fn("scriptcIsland.build")(function* (input: {
  readonly scriptcCli: string;
  readonly scriptcLibnode: Option.Option<string>;
  readonly libnodeRecord: Option.Option<string>;
  readonly optimization: string;
  readonly workerOptimization: string;
  readonly output: Option.Option<string>;
  readonly clientDist: Option.Option<string>;
  readonly skipCompileCacheSeed: boolean;
  readonly skipWorkers: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isSameOrWithin = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };
  const pathsOverlap = (left: string, right: string) =>
    isSameOrWithin(left, right) || isSameOrWithin(right, left);
  const server = yield* serverDir;
  const repoRoot = path.resolve(server, "../..");
  const distDir = path.join(server, "dist");
  const stageDir = path.join(server, ".scriptc-island");
  // Children run in other directories, so caller-relative paths are fixed here once.
  const out = path.resolve(Option.getOrElse(input.output, () => path.join(distDir, "t3-island")));
  const runtimeDir = path.dirname(out);
  const node = yield* HostProcess.ExecutablePath;
  const scriptcCli = path.resolve(input.scriptcCli);
  const scriptcLibnode = Option.isSome(input.scriptcLibnode)
    ? path.resolve(input.scriptcLibnode.value)
    : yield* defaultLibnode;
  const libnodeRecord = Option.getOrElse(
    input.libnodeRecord,
    () => `$ORIGIN/${path.basename(out)}.libnode`,
  );
  const localVp = path.join(repoRoot, "node_modules", ".bin", "vp");
  const vpBin = (yield* fs.exists(localVp)) ? localVp : "vp";
  const defaultClient = path.join(repoRoot, "apps", "web", "dist");
  const clientDist = Option.isSome(input.clientDist)
    ? Option.some(path.resolve(input.clientDist.value))
    : (yield* fs.exists(path.join(defaultClient, "index.html")))
      ? Option.some(defaultClient)
      : Option.none<string>();
  if (Option.isSome(clientDist) && !(yield* fs.exists(path.join(clientDist.value, "index.html")))) {
    return yield* fail("client dist has no index.html", clientDist.value);
  }
  const runtimeOut = path.join(runtimeDir, "island-deps", "modules");
  const clientOut = path.join(runtimeDir, "island-deps", "client");
  const undiciOut = path.join(runtimeDir, "island-deps", "undici");
  const libnodeOut = libnodeRecord.startsWith("$ORIGIN/")
    ? path.join(runtimeDir, libnodeRecord.slice("$ORIGIN/".length))
    : null;
  const protectedInputs = [
    ...(Option.isSome(clientDist) ? [clientDist.value] : []),
    scriptcCli,
    scriptcLibnode,
  ];
  const cleanupOutputs = [
    runtimeOut,
    clientOut,
    undiciOut,
    stageDir,
    ...(libnodeOut === null ? [] : [libnodeOut]),
  ];
  for (const inputPath of protectedInputs) {
    for (const outputPath of cleanupOutputs) {
      if (pathsOverlap(inputPath, outputPath)) {
        return yield* fail("build input overlaps island output", inputPath);
      }
    }
  }
  const buildOutputs = [
    runtimeOut,
    clientOut,
    undiciOut,
    stageDir,
    out,
    ...(libnodeOut === null ? [] : [libnodeOut]),
  ];
  for (const [index, left] of buildOutputs.entries()) {
    for (const right of buildOutputs.slice(index + 1)) {
      if (pathsOverlap(left, right)) {
        return yield* fail("island build outputs overlap", `${left} <> ${right}`);
      }
    }
  }

  // 1. Pack the server bundle with undici inlined. Only the top-level pack outputs are
  // disposable: native workers, libnode packs and lazy dependencies come from later steps.
  yield* fs.makeDirectory(distDir, { recursive: true });
  for (const entry of yield* fs.readDirectory(distDir)) {
    if (entry.endsWith(".mjs") || entry.endsWith(".mjs.map")) {
      yield* fs.remove(path.join(distDir, entry), { force: true });
    }
  }
  yield* run("server pack", vpBin, ["pack"], {
    cwd: server,
    env: { T3_PACK_INLINE_UNDICI: "1", T3_PACK_CLEAN: "0" },
  });

  // 2. Shape the bundle as a package the island entry imports.
  const pkgDir = path.join(stageDir, "node_modules", "t3-server");
  yield* fs.remove(stageDir, { recursive: true, force: true });
  yield* fs.makeDirectory(pkgDir, { recursive: true });
  for (const file of yield* fs.readDirectory(distDir)) {
    if (file.endsWith(".mjs"))
      yield* fs.copyFile(path.join(distDir, file), path.join(pkgDir, file));
  }
  yield* fs.writeFileString(
    path.join(pkgDir, "package.json"),
    toJson({ name: "t3-server", version: "0.0.0", main: "bin.mjs", type: "module" }),
  );
  // Runs inside the island as a t3-server submodule: links the packaged compile-cache seed into
  // the island-managed cache, never into a NODE_COMPILE_CACHE the user chose.
  yield* fs.writeFileString(
    path.join(pkgDir, "seed-compile-cache.cjs"),
    `"use strict";
const { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync } = require("node:fs");
const { getCompileCacheDir } = require("node:module");
const { dirname, join } = require("node:path");
try {
  const active = getCompileCacheDir();
  const seed = join(dirname(process.execPath), "island-deps", "compile-cache");
  if (active !== undefined && active.includes(".compile-cache") && existsSync(seed)) {
    mkdirSync(active, { recursive: true });
    for (const file of readdirSync(seed)) {
      if (!/^[a-f0-9]{8}$/.test(file)) continue;
      const target = join(active, file);
      if (existsSync(target)) continue;
      try { linkSync(join(seed, file), target); } catch { try { copyFileSync(join(seed, file), target); } catch {} }
    }
  }
} catch {}
`,
  );
  // The island imports bin.mjs as a library, so its main-module gate never passes.
  const binPath = path.join(pkgDir, "bin.mjs");
  const bin = yield* fs.readFileString(binPath);
  if (!bin.includes(ENTRY_GATE)) return yield* fail("entrypoint gate patch", binPath);
  yield* fs.writeFileString(binPath, bin.replace(ENTRY_GATE, "true/*island:always-run*/"));

  // 3. Embedded native externals and lazily unpacked runtime packages.
  const serverNodeModules = path.join(server, "node_modules");
  const store = path.join(repoRoot, "node_modules", ".pnpm");
  // Platform packages are transitive (koffi ships them per platform), so fall back to the store.
  const resolvePackageDir = Effect.fn("scriptcIsland.resolvePackageDir")(function* (name: string) {
    const direct = path.join(serverNodeModules, name);
    if (yield* fs.exists(direct)) return Option.some(direct);
    const prefix = `${name.startsWith("@") ? name.replace("/", "+") : name}@`;
    for (const candidate of (yield* fs.readDirectory(store))
      .filter((e) => e.startsWith(prefix))
      .sort()) {
      const resolved = path.join(store, candidate, "node_modules", name);
      if (yield* fs.exists(resolved)) return Option.some(resolved);
    }
    return Option.none<string>();
  });
  const collectClosure = Effect.fn("scriptcIsland.collectClosure")(function* (
    roots: ReadonlyArray<string>,
  ) {
    const dirs = new Map<string, string>();
    const seen = new Set<string>();
    const queue: Array<readonly [string, string | undefined]> = roots.map((root) => [
      root,
      undefined,
    ]);
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const [name, parent] = next;
      if (seen.has(name)) continue;
      seen.add(name);
      let src = Option.none<string>();
      if (parent !== undefined) {
        // A dependency resolves first beside its parent, as Node would find it.
        const real = yield* fs.realPath(parent);
        const container = path.basename(path.dirname(real)).startsWith("@")
          ? path.dirname(path.dirname(real))
          : path.dirname(real);
        if (yield* fs.exists(path.join(container, name))) {
          src = Option.some(path.join(container, name));
        }
      }
      if (Option.isNone(src)) src = yield* resolvePackageDir(name);
      if (Option.isNone(src)) {
        yield* Effect.logWarning(`skip ${name}: not resolvable`);
        continue;
      }
      dirs.set(name, src.value);
      const manifest = yield* fs.readFileString(path.join(src.value, "package.json")).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PackageManifest))),
        Effect.orElseSucceed(() => ({})),
      );
      for (const dependency of Object.keys({
        ...("dependencies" in manifest ? manifest.dependencies : {}),
        ...("optionalDependencies" in manifest ? manifest.optionalDependencies : {}),
      })) {
        queue.push([dependency, src.value]);
      }
    }
    return { dirs, seen };
  });
  const copyPackage = Effect.fn("scriptcIsland.copyPackage")(function* (src: string, dest: string) {
    yield* fs.remove(dest, { recursive: true, force: true });
    yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
    yield* fs.copy(yield* fs.realPath(src), dest);
  });

  const embedded = yield* collectClosure(EMBED_PACKAGES);
  for (const [name, src] of embedded.dirs) {
    yield* copyPackage(src, path.join(stageDir, "node_modules", name));
  }
  // This lane targets linux-x64; node-pty otherwise carries every prebuild and Windows PDBs.
  const nodePtyPrebuilds = path.join(stageDir, "node_modules", "node-pty", "prebuilds");
  if (yield* fs.exists(nodePtyPrebuilds)) {
    for (const entry of yield* fs.readDirectory(nodePtyPrebuilds)) {
      if (entry !== "linux-x64") {
        yield* fs.remove(path.join(nodePtyPrebuilds, entry), { recursive: true, force: true });
      }
    }
  }

  const runtime = yield* collectClosure(RUNTIME_PACKAGES);
  yield* fs.remove(runtimeOut, { recursive: true, force: true });
  for (const [name, src] of runtime.dirs) {
    if (embedded.seen.has(name)) continue;
    const dest = path.join(runtimeOut, name);
    yield* copyPackage(src, dest);
    yield* removeMatching(dest, (file) => file.endsWith(".map") || /\.d\.[cm]?ts$/.test(file));
  }
  // Payload the linux-x64 runtime never loads.
  const onnxPlatforms = path.join(runtimeOut, "onnxruntime-node", "bin", "napi-v6");
  if (yield* fs.exists(onnxPlatforms)) {
    for (const platform of yield* fs.readDirectory(onnxPlatforms)) {
      const platformDir = path.join(onnxPlatforms, platform);
      if (platform !== "linux") {
        yield* fs.remove(platformDir, { recursive: true, force: true });
        continue;
      }
      for (const arch of yield* fs.readDirectory(platformDir)) {
        if (arch !== "x64") {
          yield* fs.remove(path.join(platformDir, arch), { recursive: true, force: true });
        }
      }
    }
  }
  for (const unused of [
    // Cursor loads through createRequire, so only its CommonJS build runs.
    "@cursor/sdk/dist/bundled",
    "@cursor/sdk/dist/esm",
    // Trace viewer and HTML report assets are not browser automation.
    "playwright-core/lib/vite",
    // Node never selects zod's `@zod/source` condition.
    "zod/src",
  ]) {
    yield* fs.remove(path.join(runtimeOut, unused), { recursive: true, force: true });
  }
  // Keep the lazy payload compressed on disk; first use unpacks it (islandDeps.ts).
  for (const entry of yield* fs.readDirectory(runtimeOut)) {
    const names = entry.startsWith("@")
      ? (yield* fs.readDirectory(path.join(runtimeOut, entry))).map(
          (scoped) => `${entry}/${scoped}`,
        )
      : [entry];
    for (const name of names) {
      const source = path.join(runtimeOut, name);
      if (!(yield* fs.exists(path.join(source, "package.json")))) continue;
      yield* packModule(source, path.join(runtimeOut, `${encodeURIComponent(name)}.pack`));
    }
    yield* fs.remove(path.join(runtimeOut, entry), { recursive: true });
  }

  // Binary-only optional dependencies stay in the copied closure for the island's Node resolver,
  // but they are not JavaScript modules the compiler can require or mark directly.
  const compilePackageNames: Array<string> = [];
  for (const [name, src] of embedded.dirs) {
    const manifest = yield* fs.readFileString(path.join(src, "package.json")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PackageManifest))),
      Effect.orElseSucceed(() => ({})),
    );
    if ("main" in manifest && /\.(?:node|so|dll|dylib)$/.test(manifest.main ?? "")) continue;
    compilePackageNames.push(name);
  }

  // 4. Literal requires behind a never-set switch record the native closure's package edges
  // without evaluating native addons; --node-island marks embed the same closure.
  const requires = compilePackageNames.map((name) => `require(${toJson(name)});`).join("\n");
  yield* fs.writeFileString(
    path.join(stageDir, "entry.cjs"),
    `require("t3-server/seed-compile-cache.cjs");
if (process.env.T3_SCRIPT_C_EVALUATE_NATIVE_PACKAGE_MARKS === "1") {
${requires}
}
import("t3-server").catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`,
  );
  yield* fs.writeFileString(path.join(stageDir, "tsconfig.json"), islandTsconfig("entry.cjs"));

  // Ship the web client and undici beside the binary. Without a client the binary still serves the API.
  yield* fs.remove(clientOut, { recursive: true, force: true });
  if (Option.isSome(clientDist) && (yield* fs.exists(path.join(clientDist.value, "index.html")))) {
    yield* fs.makeDirectory(path.dirname(clientOut), { recursive: true });
    yield* fs.copy(clientDist.value, clientOut);
    yield* removeMatching(clientOut, (file) => file.endsWith(".map"));
  }
  const undici = yield* resolvePackageDir("undici");
  if (Option.isSome(undici)) {
    yield* fs.remove(undiciOut, { recursive: true, force: true });
    yield* fs.makeDirectory(path.dirname(undiciOut), { recursive: true });
    yield* fs.copy(yield* fs.realPath(undici.value), undiciOut);
  }

  // 5. Compile. The libnode pack is recorded relative to the executable; modules stay embedded
  // and extract once per content hash.
  const compiler = scriptcCommand(node, scriptcCli, [
    "build",
    path.join(stageDir, "entry.cjs"),
    `--optimization=${input.optimization}`,
    ...compilePackageNames.map((name) => `--node-island=${name}`),
    `--libnode=${libnodeRecord}`,
    "-o",
    out,
  ]);
  yield* run("island compile", compiler.command, compiler.args, {
    cwd: server,
    env: { SCRIPTC_LIBNODE: scriptcLibnode },
  });
  if (libnodeOut !== null) {
    yield* fs.remove(libnodeOut, { recursive: true, force: true });
    yield* fs.makeDirectory(path.dirname(libnodeOut), { recursive: true });
    yield* fs.copy(scriptcLibnode, libnodeOut);
  }
  yield* Effect.log(`island binary: ${out} (${yield* megabytes(out)})`);

  if (!input.skipCompileCacheSeed) {
    yield* seedCompileCache({ out, distDir: runtimeDir, scriptcLibnode });
  }

  // Sibling native workers keep short-lived helpers off the island server's startup cost.
  if (!input.skipWorkers.includes("claude-history")) {
    const workerStage = path.join(server, ".scriptc-worker-claude");
    yield* fs.remove(workerStage, { recursive: true, force: true });
    const worker = yield* compileWorker({
      entry: path.join(server, "src/claude-history-worker.ts"),
      outDir: workerStage,
      scriptcCli,
      scriptcLibnode,
    });
    yield* fs.copyFile(worker, path.join(runtimeDir, "claude-history-worker-native"));
    yield* fs.chmod(path.join(runtimeDir, "claude-history-worker-native"), 0o755);
  }
  for (const [name, entry] of Object.entries(NATIVE_WORKERS)) {
    if (input.skipWorkers.includes(name)) continue;
    const workerOut = path.join(runtimeDir, `${name}-worker-native`);
    const compiler = scriptcCommand(node, scriptcCli, [
      "build",
      path.join(server, entry),
      `--optimization=${input.workerOptimization}`,
      "-o",
      workerOut,
    ]);
    yield* run(`${name} worker compile`, compiler.command, compiler.args, {
      cwd: server,
      env: { SCRIPTC_LIBNODE: scriptcLibnode },
    });
    yield* fs.chmod(workerOut, 0o755);
    yield* Effect.log(`${name} worker: ${workerOut} (${yield* megabytes(workerOut)})`);
  }
});

/**
 * Boots the binary once in a private home and ships the compile-cache entries it writes, so a
 * user's first start reuses them. The boot gets its own --base-dir: T3CODE_HOME and a real home
 * must never reach it, or a build would open the developer's installation.
 */
const seedCompileCache = Effect.fn("scriptcIsland.seedCompileCache")(function* (input: {
  readonly out: string;
  readonly distDir: string;
  readonly scriptcLibnode: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const seedOut = path.join(input.distDir, "island-deps", "compile-cache");
  const environment = { ...(yield* HostProcess.Environment) };
  for (const key of ["T3CODE_HOME", "NODE_COMPILE_CACHE", "NODE_DISABLE_COMPILE_CACHE"]) {
    delete environment[key];
  }
  const attempt = (port: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compile-cache-seed-" });
        const child = yield* spawner.spawn(
          ChildProcess.make(
            input.out,
            ["serve", "--port", String(port), "--base-dir", path.join(home, "t3")],
            {
              cwd: input.distDir,
              env: {
                ...environment,
                HOME: home,
                T3_PTY_ADAPTER: environment["T3_PTY_ADAPTER"] ?? "sidecar",
                SCRIPTC_LIBNODE: input.scriptcLibnode,
              },
              killSignal: "SIGTERM",
              forceKillAfter: "700 millis",
            },
          ),
        );
        let log = "";
        const ready = yield* child.all.pipe(
          Stream.decodeText(),
          Stream.takeUntil((text) => (log += text).includes(SERVER_READY)),
          Stream.runDrain,
          Effect.map(() => log.includes(SERVER_READY)),
          Effect.timeoutOption("60 seconds"),
          Effect.map(Option.getOrElse(() => false)),
        );
        if (!ready) return 0;
        yield* Effect.sleep("1600 millis");
        yield* child.kill();
        const islands = path.join(home, ".cache", "scriptc", "node-islands");
        let copied = 0;
        if (!(yield* fs.exists(islands))) return copied;
        for (const cacheDir of yield* fs.readDirectoryEntries(islands)) {
          if (cacheDir.type !== "Directory" || !cacheDir.name.endsWith(".compile-cache")) continue;
          const root = path.join(islands, cacheDir.name);
          for (const runtime of yield* fs.readDirectoryEntries(root)) {
            if (runtime.type !== "Directory") continue;
            for (const file of yield* fs.readDirectory(path.join(root, runtime.name))) {
              if (!/^[a-f0-9]{8}$/.test(file)) continue;
              yield* fs.copyFile(path.join(root, runtime.name, file), path.join(seedOut, file));
              // Cache entries are written owner-only; packaged bytecode is not private.
              yield* fs.chmod(path.join(seedOut, file), 0o644);
              copied += 1;
            }
          }
        }
        return copied;
      }),
    );
  for (let tries = 0; tries < 2; tries++) {
    const port = yield* Random.nextIntBetween(24000, 44000);
    yield* fs.remove(seedOut, { recursive: true, force: true });
    yield* fs.makeDirectory(seedOut, { recursive: true });
    const copied = yield* attempt(port);
    if (copied >= 50) {
      yield* Effect.log(`compile cache seed: ${copied} entries`);
      return;
    }
  }
  yield* fs.remove(seedOut, { recursive: true, force: true });
  return yield* fail("compile-cache seed");
});

const REQUIRED_DIST = [
  "t3-island",
  "t3-island.libnode/libnode.so.137",
  "claude-history-worker-native",
  ...Object.keys(NATIVE_WORKERS).map((name) => `${name}-worker-native`),
  "island-deps/undici/package.json",
];

const packageIsland = Effect.fn("scriptcIsland.package")(function* (input: {
  readonly outDir: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const distDir = path.join(yield* serverDir, "dist");
  const outDir = path.resolve(
    Option.getOrElse(input.outDir, () => path.join(distDir, "release-island")),
  );
  // Archives are made in a private stage; the out dir only gains or replaces these three.
  const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scriptc-package-" });
  const platform = `${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`;
  const xzOptions = yield* Config.String("XZ_OPT").pipe(Config.withDefault("-6 -T0"));
  for (const file of REQUIRED_DIST) {
    if (!(yield* fs.exists(path.join(distDir, file)))) {
      return yield* fail("package input (run the build command first)", path.join(distDir, file));
    }
  }
  // The ptylib sidecar is built outside this repository; without it the launcher keeps node-pty.
  const hasPtySidecar = yield* fs.exists(path.join(distDir, "ptylib-sidecar"));
  // cp -a keeps the libnode pack's relative symlinks; this lane is Linux-only.
  const copy = Effect.fn("scriptcIsland.copy")(function* (from: string, to: string) {
    yield* fs.makeDirectory(path.dirname(to), { recursive: true });
    yield* run("package copy", "cp", ["-a", from, to], { cwd: distDir });
  });
  const archive = (stage: string, file: string) =>
    run("package archive", "tar", ["-C", stage, "-cJf", file, "."], {
      cwd: distDir,
      env: { XZ_OPT: xzOptions },
    });

  const stageServer = Effect.fn("scriptcIsland.stageServer")(function* (
    name: string,
    slim: boolean,
  ) {
    const stage = path.join(workDir, name);
    yield* fs.makeDirectory(stage, { recursive: true });
    for (const relative of [
      "t3-island",
      "claude-history-worker-native",
      ...Object.keys(NATIVE_WORKERS).map((worker) => `${worker}-worker-native`),
      "island-deps",
      ...(hasPtySidecar ? ["ptylib-sidecar"] : []),
      ...(slim ? [] : ["t3-island.libnode"]),
    ]) {
      yield* copy(path.join(distDir, relative), path.join(stage, relative));
    }
    const lines = ["#!/bin/sh", 'HERE=$(cd "$(dirname "$0")" && pwd)'];
    if (hasPtySidecar) lines.push('export T3_PTY_ADAPTER="${T3_PTY_ADAPTER:-sidecar}"');
    if (slim) {
      lines.push(
        'if [ -z "${SCRIPTC_LIBNODE:-}" ]; then',
        '  for candidate in "$HERE/scriptc-libnode-linux-x64-gnu" "$HOME/.local/share/scriptc/libnode-linux-x64-gnu"; do',
        '    if [ -f "$candidate/libnode.so.137" ]; then SCRIPTC_LIBNODE=$candidate; break; fi',
        "  done",
        "fi",
        'if [ -z "${SCRIPTC_LIBNODE:-}" ]; then',
        '  echo "t3: libnode pack not found; extract scriptc-libnode-linux-x64-gnu.tar.xz beside t3 or set SCRIPTC_LIBNODE" >&2',
        "  exit 1",
        "fi",
        "export SCRIPTC_LIBNODE",
      );
    }
    lines.push('exec "$HERE/t3-island" "$@"');
    yield* fs.writeFileString(path.join(stage, "t3"), `${lines.join("\n")}\n`, { mode: 0o755 });
    return stage;
  });

  const archives = {
    [`t3code-scriptc-server-${platform}.tar.xz`]: yield* stageServer("full", false),
    [`t3code-scriptc-server-slim-${platform}.tar.xz`]: yield* stageServer("slim", true),
    [`scriptc-libnode-${platform}-gnu.tar.xz`]: path.join(workDir, "libnode-stage"),
  };
  yield* copy(
    path.join(distDir, "t3-island.libnode"),
    path.join(workDir, "libnode-stage", "scriptc-libnode-linux-x64-gnu"),
  );
  yield* fs.makeDirectory(outDir, { recursive: true });
  for (const [file, stage] of Object.entries(archives)) {
    yield* archive(stage, path.join(workDir, file));
    yield* fs.remove(path.join(outDir, file), { force: true });
    yield* fs.copyFile(path.join(workDir, file), path.join(outDir, file));
    yield* Effect.log(`${file} ${yield* megabytes(path.join(outDir, file))}`);
  }
});

const command = Command.make("scriptc-island").pipe(
  Command.withDescription("Build and package the opt-in scriptc island server."),
  Command.withSubcommands([
    Command.make(
      "build",
      {
        scriptcCli: scriptcCliFlag,
        scriptcLibnode: scriptcLibnodeFlag,
        libnodeRecord: Flag.String("libnode-record").pipe(
          Flag.withDescription(
            "Where the binary looks for libnode (default $ORIGIN/<out>.libnode).",
          ),
          Flag.optional,
        ),
        optimization: Flag.String("optimization").pipe(Flag.withDefault("dev")),
        workerOptimization: Flag.String("worker-optimization").pipe(Flag.withDefault("dev")),
        output: Flag.String("output").pipe(
          Flag.withDescription("The island binary (default dist/t3-island)."),
          Flag.optional,
        ),
        clientDist: Flag.String("client-dist").pipe(
          Flag.withFallbackConfig(Config.String("T3CODE_CLIENT_DIST")),
          Flag.withDescription("A built web client to ship (default apps/web/dist when built)."),
          Flag.optional,
        ),
        skipCompileCacheSeed: Flag.Boolean("skip-compile-cache-seed").pipe(Flag.withDefault(false)),
        skipWorkers: Flag.Literals("skip-worker", WORKER_NAMES).pipe(Flag.atLeast(0)),
      },
      build,
    ).pipe(Command.withDescription("Compile the island binary and its native workers into dist.")),
    Command.make(
      "package",
      {
        outDir: Flag.String("out-dir").pipe(
          Flag.withDescription("Archive directory (default dist/release-island)."),
          Flag.optional,
        ),
      },
      (input) => packageIsland(input).pipe(Effect.scoped),
    ).pipe(Command.withDescription("Archive a built island as full, slim and libnode tarballs.")),
    Command.make(
      "compile-worker",
      {
        entry: Argument.String("entry"),
        outDir: Argument.String("out-dir"),
        scriptcCli: scriptcCliFlag,
        scriptcLibnode: scriptcLibnodeFlag,
      },
      (input) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          yield* compileWorker({
            entry: path.resolve(input.entry),
            outDir: input.outDir,
            scriptcCli: input.scriptcCli,
            scriptcLibnode: Option.isSome(input.scriptcLibnode)
              ? input.scriptcLibnode.value
              : yield* defaultLibnode,
          });
        }),
    ).pipe(Command.withDescription("Bundle and compile one worker entry with scriptc.")),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
