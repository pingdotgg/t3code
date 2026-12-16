// Build the full server as a scriptc binary running in an embedded Node island.
// The vp-pack bundle is shaped as an npm package and imported dynamically; literal
// requires embed its native externals. The bundle's import.meta.main gate is stripped
// because the island imports it as a library.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

const serverDir = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
const repoRoot = NodePath.resolve(serverDir, "../..");
const distDir = NodePath.join(serverDir, "dist");
const stageDir = NodePath.join(serverDir, ".scriptc-island");
const out = process.env.SCRIPTC_OUT ?? NodePath.join(distDir, "t3-island");

const run = (command, args, env = {}) => {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: serverDir,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
};

const vpBin = NodeFS.existsSync(NodePath.join(repoRoot, "node_modules", ".bin", "vp"))
  ? NodePath.join(repoRoot, "node_modules", ".bin", "vp")
  : "vp";

// 1. pack the server bundle (inlining undici for the island). Only the
// top-level pack outputs are disposable; sibling native binaries, libnode
// packs, lazy dependencies, and the web client are artifacts of this lane's
// other build steps and must survive a rebuild.
NodeFS.mkdirSync(distDir, { recursive: true });
for (const entry of NodeFS.readdirSync(distDir)) {
  if (entry.endsWith(".mjs") || entry.endsWith(".mjs.map")) {
    NodeFS.rmSync(NodePath.join(distDir, entry), { force: true });
  }
}
run(vpBin, ["pack"], { T3_PACK_INLINE_UNDICI: "1", T3_PACK_CLEAN: "0" });

// 2. shape the island package tree
const pkgDir = NodePath.join(stageDir, "node_modules", "t3-server");
NodeFS.rmSync(stageDir, { recursive: true, force: true });
NodeFS.mkdirSync(pkgDir, { recursive: true });
for (const file of NodeFS.readdirSync(distDir)) {
  if (file.endsWith(".mjs"))
    NodeFS.copyFileSync(NodePath.join(distDir, file), NodePath.join(pkgDir, file));
}
NodeFS.writeFileSync(
  NodePath.join(pkgDir, "package.json"),
  JSON.stringify({ name: "t3-server", version: "0.0.0", main: "bin.mjs", type: "module" }),
);

// Runs inside the island because it is a t3-server submodule; top-level entry
// code itself is native scriptc and node:module there is the compiled-program
// surface, not the island's.
NodeFS.writeFileSync(
  NodePath.join(pkgDir, "seed-compile-cache.cjs"),
  `"use strict";
const { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync } = require("node:fs");
const { getCompileCacheDir } = require("node:module");
const { dirname, join } = require("node:path");
try {
  const active = getCompileCacheDir();
  const seed = join(dirname(process.execPath), "island-deps", "compile-cache");
  // NODE_COMPILE_CACHE is the user's own choice; only the island-managed
  // .compile-cache directory receives packaged entries.
  if (active !== undefined && active.includes(".compile-cache") && existsSync(seed)) {
    mkdirSync(active, { recursive: true });
    for (const file of readdirSync(seed)) {
      if (!/^[a-f0-9]{8}$/.test(file)) continue;
      const target = join(active, file);
      if (existsSync(target)) continue;
      try {
        linkSync(join(seed, file), target);
      } catch {
        try { copyFileSync(join(seed, file), target); } catch {}
      }
    }
  }
} catch {}
`,
);

// strip the self-execute gate: the bundle runs the CLI only when it is the
// main module, which inside the island it never is
const binPath = NodePath.join(pkgDir, "bin.mjs");
let bin = NodeFS.readFileSync(binPath, "utf8");
const gate =
  "isEntrypoint({moduleUrl:import.meta.url,entryPath:process.argv[1],runtimeMain:import.meta.main})";
if (!bin.includes(gate))
  throw new Error("bin.mjs entrypoint gate shape changed — update the patch");
bin = bin.replace(gate, "true/*island:always-run*/");
NodeFS.writeFileSync(binPath, bin);

// 3. native externals embed in the island through literal entry requires.
// Larger runtime feature packages ship beside the binary and are copied into
// the island extraction lazily by server code; embedding them makes the
// compiler scan hundreds of megabytes of JavaScript it never lowers.
const EMBED_PACKAGES = [
  "@ff-labs/fff-node",
  "ffi-rs",
  "koffi",
  "@koromix/koffi-linux-x64",
  "node-pty",
];
const RUNTIME_PACKAGES = [
  "@breezystack/lamejs",
  "transcribe-cpp",
  "@cursor/sdk",
  "zod",
  "playwright-core",
  "onnxruntime-node",
  "speech-rule-engine",
];
const serverNodeModules = NodePath.join(serverDir, "node_modules");
// Platform packages are transitive (koffi ships them per-platform); resolve
// through the pnpm store when the hoist does not link them at the top level.
const resolvePackageDir = (name) => {
  const direct = NodePath.join(serverNodeModules, name);
  if (NodeFS.existsSync(direct)) return direct;
  const encoded = name.startsWith("@") ? name.replace("/", "+") : name;
  const store = NodePath.join(repoRoot, "node_modules", ".pnpm");
  const candidates = NodeFS.readdirSync(store)
    .filter((entry) => entry.startsWith(`${encoded}@`))
    .sort();
  for (const candidate of candidates) {
    const resolved = NodePath.join(store, candidate, "node_modules", name);
    if (NodeFS.existsSync(resolved)) return resolved;
  }
  return undefined;
};
const packageContainer = (src) => {
  const real = NodeFS.realpathSync(src);
  const parent = NodePath.dirname(real);
  return NodePath.basename(parent).startsWith("@") ? NodePath.dirname(parent) : parent;
};
const resolveDependencyDir = (name, parentSrc) => {
  if (parentSrc !== undefined) {
    const sibling = NodePath.join(packageContainer(parentSrc), name);
    if (NodeFS.existsSync(sibling)) return sibling;
  }
  return resolvePackageDir(name);
};
const collectClosure = (roots) => {
  const ordered = [];
  const dirs = new Map();
  const seen = new Set();
  const walk = (name, parentSrc) => {
    if (seen.has(name)) return;
    seen.add(name);
    const src = resolveDependencyDir(name, parentSrc);
    if (src === undefined) {
      console.warn(`skip ${name}: not resolvable`);
      return;
    }
    ordered.push(name);
    dirs.set(name, src);
    let manifest = {};
    try {
      manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(src, "package.json"), "utf8"));
    } catch {
      return;
    }
    for (const dep of Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
    })) {
      walk(dep, src);
    }
  };
  for (const name of roots) walk(name);
  return { ordered, dirs, seen };
};
const copyPackage = (src, dest) => {
  NodeFS.rmSync(dest, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
  NodeFS.cpSync(NodeFS.realpathSync(src), dest, { recursive: true, verbatimSymlinks: false });
};
const stripPackageNoise = (dir) => {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) stripPackageNoise(full);
    else if (entry.name.endsWith(".map") || /\.d\.[cm]?ts$/.test(entry.name))
      NodeFS.rmSync(full, { force: true });
  }
};

const moduleArchiveName = (name) => `${encodeURIComponent(name)}.pack`;
const archivePackage = (src, dest) => {
  const entries = [];
  const chunks = [];
  let offset = 0;
  const walk = (dir, relative) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = NodePath.join(dir, entry.name);
      const rel = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        entries.push({ p: rel, t: "d" });
        walk(full, rel);
      } else if (entry.isFile()) {
        const data = NodeFS.readFileSync(full);
        const stat = NodeFS.statSync(full);
        entries.push({ p: rel, t: "f", m: stat.mode & 0o777, o: offset, s: data.length });
        chunks.push(data);
        offset += data.length;
      }
    }
  };
  walk(NodeFS.realpathSync(src), "");
  const manifest = Buffer.from(JSON.stringify(entries));
  const header = Buffer.alloc(12);
  header.write("T3PACK01", 0, "utf8");
  header.writeUInt32LE(manifest.length, 8);
  const packed = NodeZlib.zstdCompressSync(Buffer.concat([header, manifest, ...chunks]), {
    params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 19 },
  });
  NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
  NodeFS.writeFileSync(dest, packed);
};

const embedded = collectClosure(EMBED_PACKAGES);
for (const name of embedded.ordered) {
  copyPackage(embedded.dirs.get(name), NodePath.join(stageDir, "node_modules", name));
}

// This build targets linux-x64. node-pty ships every prebuild plus ~20MB of
// Windows PDB debug symbols; embedding the whole package would carry all of
// them into the linux artifact even though the runtime loader never probes
// those directories.
const nodePtyPrebuilds = NodePath.join(stageDir, "node_modules", "node-pty", "prebuilds");
if (NodeFS.existsSync(nodePtyPrebuilds)) {
  for (const entry of NodeFS.readdirSync(nodePtyPrebuilds)) {
    if (entry !== "linux-x64") {
      NodeFS.rmSync(NodePath.join(nodePtyPrebuilds, entry), { recursive: true, force: true });
    }
  }
}

// Runtime modules stay outside the embedded module tree. Their dependency
// closure is copied with package manifests intact so lazy provisioning can
// resolve the same graph Node would.
const runtime = collectClosure(RUNTIME_PACKAGES);
const runtimeOutRoot = NodePath.join(distDir, "island-deps", "modules");
NodeFS.rmSync(runtimeOutRoot, { recursive: true, force: true });
for (const name of runtime.ordered) {
  if (embedded.seen.has(name)) continue;
  const dest = NodePath.join(runtimeOutRoot, name);
  copyPackage(runtime.dirs.get(name), dest);
  stripPackageNoise(dest);
}

// onnxruntime ships every OS/architecture in one package; this linux-x64
// binary can only load the linux/x64 binding.
const onnxPlatforms = NodePath.join(runtimeOutRoot, "onnxruntime-node", "bin", "napi-v6");
if (NodeFS.existsSync(onnxPlatforms)) {
  for (const platform of NodeFS.readdirSync(onnxPlatforms)) {
    const platformDir = NodePath.join(onnxPlatforms, platform);
    if (platform !== "linux") {
      NodeFS.rmSync(platformDir, { recursive: true, force: true });
      continue;
    }
    for (const arch of NodeFS.readdirSync(platformDir)) {
      if (arch !== "x64")
        NodeFS.rmSync(NodePath.join(platformDir, arch), { recursive: true, force: true });
    }
  }
}
// Cursor is loaded through createRequire, so only its CommonJS build runs here.
for (const unused of ["bundled", "esm"]) {
  NodeFS.rmSync(NodePath.join(runtimeOutRoot, "@cursor/sdk", "dist", unused), {
    recursive: true,
    force: true,
  });
}
// Playwright's trace viewer and HTML report assets are not part of browser
// automation; keeping them doubles the package payload the compiler would scan.
NodeFS.rmSync(NodePath.join(runtimeOutRoot, "playwright-core", "lib", "vite"), {
  recursive: true,
  force: true,
});

// Node never selects zod's `@zod/source` export condition; the TypeScript
// sources are larger than the runtime builds.
NodeFS.rmSync(NodePath.join(runtimeOutRoot, "zod", "src"), { recursive: true, force: true });

// Keep the lazy payload compressed on disk. XZ compresses the release tarball either
// way, but raw modules would otherwise double the installed footprint before first use.
for (const entry of NodeFS.readdirSync(runtimeOutRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  if (!entry.name.startsWith("@")) {
    const source = NodePath.join(runtimeOutRoot, entry.name);
    if (!NodeFS.existsSync(NodePath.join(source, "package.json"))) continue;
    archivePackage(source, NodePath.join(runtimeOutRoot, moduleArchiveName(entry.name)));
    NodeFS.rmSync(source, { recursive: true, force: true });
    continue;
  }
  const scopeDir = NodePath.join(runtimeOutRoot, entry.name);
  for (const scoped of NodeFS.readdirSync(scopeDir)) {
    const name = `${entry.name}/${scoped}`;
    const source = NodePath.join(scopeDir, scoped);
    if (!NodeFS.existsSync(NodePath.join(source, "package.json"))) continue;
    archivePackage(source, NodePath.join(runtimeOutRoot, moduleArchiveName(name)));
    NodeFS.rmSync(source, { recursive: true, force: true });
  }
  NodeFS.rmSync(scopeDir, { recursive: true, force: true });
}

// 4. literal requires record lazy edges for the native external closure; explicit
// compiler marks place the full closure in the island without executing it here.
const requires = embedded.ordered.map((name) => `require(${JSON.stringify(name)});`).join("\n");
NodeFS.writeFileSync(
  NodePath.join(stageDir, "entry.cjs"),
  `require("t3-server/seed-compile-cache.cjs");
// The literal requires record lazy package edges behind a never-set switch;
// explicit compiler marks embed the same closure without evaluating native addons.
if (process.env.T3_SCRIPT_C_EVALUATE_NATIVE_PACKAGE_MARKS === "1") {
${requires}
}
import("t3-server").catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`,
);

// ship the web client beside the binary when a dist is available:
// T3CODE_CLIENT_DIST points at a built client directory (the release workflow
// downloads the client-dist artifact); without it the binary still boots and
// serves the API, just not the web UI.
const defaultClientDist = NodePath.join(repoRoot, "apps", "web", "dist");
const clientDist =
  process.env.T3CODE_CLIENT_DIST ??
  (NodeFS.existsSync(NodePath.join(defaultClientDist, "index.html"))
    ? defaultClientDist
    : undefined);
if (
  clientDist !== undefined &&
  clientDist.length > 0 &&
  NodeFS.existsSync(NodePath.join(clientDist, "index.html"))
) {
  const clientOut = NodePath.join(serverDir, "dist", "island-deps", "client");
  NodeFS.rmSync(clientOut, { recursive: true, force: true });
  NodeFS.mkdirSync(clientOut, { recursive: true });
  NodeFS.cpSync(clientDist, clientOut, { recursive: true, verbatimSymlinks: false });
  // sourcemaps are a third of the payload and never served in production
  const stripMaps = (dir) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) stripMaps(full);
      else if (entry.name.endsWith(".map")) NodeFS.rmSync(full, { force: true });
    }
  };
  stripMaps(clientOut);
}

// ship undici beside the binary for the island runtime provisioning fallback
const undiciSrc = resolvePackageDir("undici");
if (undiciSrc !== undefined) {
  const undiciOut = NodePath.join(serverDir, "dist", "island-deps", "undici");
  NodeFS.rmSync(undiciOut, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.dirname(undiciOut), { recursive: true });
  NodeFS.cpSync(NodeFS.realpathSync(undiciSrc), undiciOut, {
    recursive: true,
    verbatimSymlinks: false,
  });
}
NodeFS.writeFileSync(
  NodePath.join(stageDir, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      strict: true,
      noImplicitOverride: false,
      target: "es2022",
      module: "commonjs",
      checkJs: true,
      allowJs: true,
    },
    include: ["entry.cjs"],
  }),
);

// 5. compile
const scriptcCli = process.env.SCRIPTC_CLI;
if (scriptcCli === undefined) {
  throw new Error("Set SCRIPTC_CLI to the scriptc CLI JavaScript entrypoint.");
}
const scriptcLibnode =
  process.env.SCRIPTC_LIBNODE ??
  NodePath.resolve(
    NodePath.dirname(process.execPath),
    "../lib/node_modules/@scriptc/libnode-linux-x64-gnu",
  );
run(
  process.execPath,
  [
    scriptcCli,
    "build",
    NodePath.join(stageDir, "entry.cjs"),
    `--optimization=${process.env.SCRIPTC_OPTIMIZATION ?? "dev"}`,
    // The entry's package references are deliberately lazy so they do not
    // evaluate at startup; explicit marks still place their closure in the island.
    ...embedded.ordered.map((name) => `--node-island=${name}`),
    // Record the pack relative to the executable without selecting the
    // compiler's beside module layout: the modules stay embedded and extract
    // once per content hash instead of hashing on every start.
    `--libnode=${process.env.SCRIPTC_LIBNODE_RECORD ?? `$ORIGIN/${NodePath.basename(out)}.libnode`}`,
    "-o",
    out,
  ],
  {
    SCRIPTC_LIBNODE: scriptcLibnode,
  },
);
const libnodeRecord =
  process.env.SCRIPTC_LIBNODE_RECORD ?? `$ORIGIN/${NodePath.basename(out)}.libnode`;
if (libnodeRecord.startsWith("$ORIGIN/")) {
  const libnodeSource = scriptcLibnode;
  const libnodeOut = `${out}.libnode`;
  NodeFS.rmSync(libnodeOut, { recursive: true, force: true });
  NodeFS.cpSync(libnodeSource, libnodeOut, { recursive: true, verbatimSymlinks: false });
}
console.log(`island binary: ${out} (${(NodeFS.statSync(out).size / 1048576).toFixed(1)}MB)`);

const sleepSync = (ms) => {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
};

// Node's portable entries key the sibling island tree independent of the
// user's home/install prefix (the runtime enables them). Boot once in a
// private home and ship the entries; entry.cjs links them into each user's
// island cache before importing the server.
const generateCompileCacheSeed = () => {
  if (process.env.T3_SCRIPTC_COMPILE_CACHE_SEED === "0") return;
  const seedOut = NodePath.join(serverDir, "dist", "island-deps", "compile-cache");
  NodeFS.rmSync(seedOut, { recursive: true, force: true });
  NodeFS.mkdirSync(seedOut, { recursive: true });
  let failure = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-compile-cache-seed-"));
    const logPath = NodePath.join(home, "server.log");
    const logFd = NodeFS.openSync(logPath, "w");
    const port = 24000 + ((process.pid + attempt * 977) % 20000);
    const env = {
      ...process.env,
      HOME: home,
      T3_PTY_ADAPTER: process.env.T3_PTY_ADAPTER ?? "sidecar",
      SCRIPTC_LIBNODE: scriptcLibnode,
    };
    delete env.NODE_COMPILE_CACHE;
    delete env.NODE_DISABLE_COMPILE_CACHE;
    const child = NodeChildProcess.spawn(out, ["serve", "--port", String(port)], {
      cwd: distDir,
      env,
      stdio: ["ignore", logFd, logFd],
    });
    NodeFS.closeSync(logFd);
    let ready = false;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !ready) {
      try {
        ready = NodeFS.readFileSync(logPath, "utf8").includes("T3 Code server is ready.");
      } catch {}
      if (!ready) sleepSync(100);
    }
    if (ready) sleepSync(1600);
    try {
      child.kill("SIGTERM");
    } catch {}
    sleepSync(700);
    try {
      child.kill("SIGKILL");
    } catch {}
    if (!ready) {
      failure = `server did not become ready on port ${port}; log: ${logPath}`;
      if (attempt !== 2) NodeFS.rmSync(home, { recursive: true, force: true });
      continue;
    }
    const islands = NodePath.join(home, ".cache", "scriptc", "node-islands");
    let copied = 0;
    let bytes = 0;
    if (NodeFS.existsSync(islands)) {
      for (const cacheDir of NodeFS.readdirSync(islands, { withFileTypes: true })) {
        if (!cacheDir.isDirectory() || !cacheDir.name.endsWith(".compile-cache")) continue;
        const root = NodePath.join(islands, cacheDir.name);
        for (const runtime of NodeFS.readdirSync(root, { withFileTypes: true })) {
          if (!runtime.isDirectory()) continue;
          const runtimeDir = NodePath.join(root, runtime.name);
          for (const file of NodeFS.readdirSync(runtimeDir)) {
            if (!/^[a-f0-9]{8}$/.test(file)) continue;
            const source = NodePath.join(runtimeDir, file);
            const target = NodePath.join(seedOut, file);
            NodeFS.copyFileSync(source, target);
            // mkstemp cache entries are owner-only; packaged bytecode is not private.
            NodeFS.chmodSync(target, 0o644);
            copied += 1;
            bytes += NodeFS.statSync(source).size;
          }
        }
      }
    }
    NodeFS.rmSync(home, { recursive: true, force: true });
    if (copied >= 50) {
      console.log(`compile cache seed: ${copied} entries (${(bytes / 1048576).toFixed(1)}MB)`);
      return;
    }
    failure = `compile-cache seed produced only ${copied} entries`;
  }
  NodeFS.rmSync(seedOut, { recursive: true, force: true });
  NodeFS.mkdirSync(seedOut, { recursive: true });
  throw new Error(failure || "compile-cache seed generation failed");
};
generateCompileCacheSeed();

// Claude history already has a process boundary and a JSON argv/stdout wire,
// so it lowers to a sibling native worker without changing the adapter
// contract. The adapter points the worker at the server's libnode pack.
if (process.env.T3_SCRIPT_CLAUDE_WORKER !== "0") {
  const workerStage = NodePath.join(serverDir, ".scriptc-worker-claude");
  const workerOut = NodePath.join(workerStage, "claude-history-worker-native");
  NodeFS.rmSync(workerStage, { recursive: true, force: true });
  run(
    process.execPath,
    [
      NodePath.join(serverDir, "scripts/scriptc-workers/compile-worker.mjs"),
      NodePath.join(serverDir, "src/claude-history-worker.ts"),
      workerStage,
    ],
    {
      SCRIPTC_CLI: scriptcCli,
      SCRIPTC_LIBNODE: scriptcLibnode,
    },
  );
  const packagedWorker = NodePath.join(distDir, "claude-history-worker-native");
  NodeFS.copyFileSync(workerOut, packagedWorker);
  NodeFS.chmodSync(packagedWorker, 0o755);
  console.log(
    `claude history worker: ${packagedWorker} (${(NodeFS.statSync(packagedWorker).size / 1048576).toFixed(1)}MB)`,
  );
}

// Peer DNS lookup is another stdin/stdout process boundary, but unlike the
// Claude worker it uses only node builtins. Compiling the entry directly
// keeps it fully native and avoids the island boot cost of re-entering the
// compatibility server for every resolver worker.
if (process.env.T3_SCRIPT_PEER_WORKER !== "0") {
  const peerWorkerOut = NodePath.join(distDir, "peer-name-lookup-worker-native");
  run(
    process.execPath,
    [
      scriptcCli,
      "build",
      NodePath.join(serverDir, "src/peer/peer-name-lookup-worker.ts"),
      `--optimization=${process.env.SCRIPTC_WORKER_OPTIMIZATION ?? "dev"}`,
      "-o",
      peerWorkerOut,
    ],
    {
      SCRIPTC_LIBNODE: scriptcLibnode,
    },
  );
  NodeFS.chmodSync(peerWorkerOut, 0o755);
  console.log(
    `peer lookup worker: ${peerWorkerOut} (${(NodeFS.statSync(peerWorkerOut).size / 1048576).toFixed(1)}MB)`,
  );
}

// Worktree deletion is a small node:fs process boundary. Lowering it avoids
// paying the island server's startup cost before large node_modules removals.
if (process.env.T3_SCRIPT_WORKTREE_WORKER !== "0") {
  const worktreeWorkerOut = NodePath.join(distDir, "remove-worktree-contents-worker-native");
  run(
    process.execPath,
    [
      scriptcCli,
      "build",
      NodePath.join(serverDir, "src/vcs/remove-worktree-contents-worker.ts"),
      `--optimization=${process.env.SCRIPTC_WORKER_OPTIMIZATION ?? "dev"}`,
      "-o",
      worktreeWorkerOut,
    ],
    {
      SCRIPTC_LIBNODE: scriptcLibnode,
    },
  );
  NodeFS.chmodSync(worktreeWorkerOut, 0o755);
  console.log(
    `worktree removal worker: ${worktreeWorkerOut} (${(NodeFS.statSync(worktreeWorkerOut).size / 1048576).toFixed(1)}MB)`,
  );
}

// Managed Codex invokes its token helper on a refresh cadence. The helper is
// only a Unix-socket JSON exchange, so compiling it directly keeps that auth
// path out of the island server bootstrap entirely.
if (process.env.T3_SCRIPT_CHATGPT_TOKEN_WORKER !== "0") {
  const tokenWorkerOut = NodePath.join(distDir, "managed-chatgpt-token-worker-native");
  run(
    process.execPath,
    [
      scriptcCli,
      "build",
      NodePath.join(serverDir, "src/provider/managed-chatgpt-token-worker.ts"),
      `--optimization=${process.env.SCRIPTC_WORKER_OPTIMIZATION ?? "dev"}`,
      "-o",
      tokenWorkerOut,
    ],
    {
      SCRIPTC_LIBNODE: scriptcLibnode,
    },
  );
  NodeFS.chmodSync(tokenWorkerOut, 0o755);
  console.log(
    `managed ChatGPT token worker: ${tokenWorkerOut} (${(NodeFS.statSync(tokenWorkerOut).size / 1048576).toFixed(1)}MB)`,
  );
}

// ACP terminal fallback invokes acp-mcp-call once per tool use. The stdio
// bridge stays in the island because it is a long-lived session process, but
// the per-call client is a self-contained native HTTP/MCP exchange.
if (process.env.T3_SCRIPT_ACP_CALL_WORKER !== "0") {
  const acpCallWorkerOut = NodePath.join(distDir, "acp-mcp-call-worker-native");
  run(
    process.execPath,
    [
      scriptcCli,
      "build",
      NodePath.join(serverDir, "src/mcp/acp-mcp-call-worker.ts"),
      `--optimization=${process.env.SCRIPTC_WORKER_OPTIMIZATION ?? "dev"}`,
      "-o",
      acpCallWorkerOut,
    ],
    {
      SCRIPTC_LIBNODE: scriptcLibnode,
    },
  );
  NodeFS.chmodSync(acpCallWorkerOut, 0o755);
  console.log(
    `ACP MCP call worker: ${acpCallWorkerOut} (${(NodeFS.statSync(acpCallWorkerOut).size / 1048576).toFixed(1)}MB)`,
  );
}

// Attachment text extraction is a frequent large-document user flow and was
// previously charged the whole island server's boot cost for every file. Its
// zip dependency still uses a Node island, but the worker boundary is now a
// small sibling executable rather than the compatibility server itself.
if (process.env.T3_SCRIPT_DOCUMENT_WORKER !== "0") {
  const documentWorkerOut = NodePath.join(distDir, "document-text-worker-native");
  run(
    process.execPath,
    [
      scriptcCli,
      "build",
      NodePath.join(serverDir, "src/provider/document-text-worker.ts"),
      `--optimization=${process.env.SCRIPTC_WORKER_OPTIMIZATION ?? "dev"}`,
      "-o",
      documentWorkerOut,
    ],
    {
      SCRIPTC_LIBNODE: scriptcLibnode,
    },
  );
  NodeFS.chmodSync(documentWorkerOut, 0o755);
  console.log(
    `document text worker: ${documentWorkerOut} (${(NodeFS.statSync(documentWorkerOut).size / 1048576).toFixed(1)}MB)`,
  );
}

// The process launcher is long-lived, but otherwise only relays IPC and child
// stdio. A native sibling keeps that resident helper at a few MB instead of a
// second copy of the island server.
if (process.env.T3_SCRIPT_PROCESS_LAUNCHER_WORKER !== "0") {
  const processLauncherWorkerOut = NodePath.join(distDir, "process-launcher-worker-native");
  run(
    process.execPath,
    [
      scriptcCli,
      "build",
      NodePath.join(serverDir, "src/process/processLauncherWorker.ts"),
      `--optimization=${process.env.SCRIPTC_WORKER_OPTIMIZATION ?? "dev"}`,
      "-o",
      processLauncherWorkerOut,
    ],
    {
      SCRIPTC_LIBNODE: scriptcLibnode,
    },
  );
  NodeFS.chmodSync(processLauncherWorkerOut, 0o755);
  console.log(
    `process launcher worker: ${processLauncherWorkerOut} (${(NodeFS.statSync(processLauncherWorkerOut).size / 1048576).toFixed(1)}MB)`,
  );
}
