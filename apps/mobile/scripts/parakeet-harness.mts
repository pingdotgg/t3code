// Builds ParakeetEngine.swift for macOS against the FluidAudio files the iOS pod builds, then
// runs the harness phases. The first run clones FluidAudio and downloads the model (~480 MB)
// into the cache directory, outside the repo. Usage: node scripts/parakeet-harness.mts
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const moduleRoot = NodeURL.fileURLToPath(
  new URL("../modules/t3-voice-transcription/", import.meta.url),
);
const podspec = JSON.parse(
  NodeFS.readFileSync(NodePath.join(moduleRoot, "ios/vendor/FluidAudio.podspec.json"), "utf8"),
) as { version: string; source: { git: string; commit: string }; source_files: string[] };
const env = process.env;
const cache =
  env.PARAKEET_HARNESS_CACHE ??
  NodePath.join(NodeOS.homedir(), "Library/Caches/mtalk-parakeet-harness");
const checkout = NodePath.join(cache, `FluidAudio-${podspec.source.commit.slice(0, 12)}`);
const build = NodePath.join(cache, "build");
const models = NodePath.join(cache, "models");

function run(command: string, args: string[], options: NodeChildProcess.ExecFileSyncOptions = {}) {
  NodeChildProcess.execFileSync(command, args, { stdio: "inherit", ...options });
}

if (!NodeFS.existsSync(checkout)) {
  // The podspec pins a commit (v0.15.8), so a moved tag can't change what is built.
  const git = (...args: string[]) =>
    run("git", ["-c", "advice.detachedHead=false", "-C", checkout, ...args]);
  NodeFS.mkdirSync(checkout, { recursive: true });
  try {
    git("init", "--quiet");
    git("fetch", "--quiet", "--depth", "1", podspec.source.git, podspec.source.commit);
    git("checkout", "--quiet", "FETCH_HEAD");
  } catch (error) {
    // A half-made checkout would be taken for a complete one on the next run.
    NodeFS.rmSync(checkout, { recursive: true, force: true });
    throw error;
  }
}

const sources = podspec.source_files.flatMap((pattern) =>
  NodeFS.globSync(pattern.replace("{c,h}", "c"), { cwd: checkout }).map((file) =>
    NodePath.join(checkout, file),
  ),
);
const swiftSources = sources.filter((file) => file.endsWith(".swift"));
const cSources = sources.filter((file) => file.endsWith(".c"));
const machInclude = NodePath.join(checkout, "Sources/MachTaskSelfWrapper/include");
const target = "arm64-apple-macos14.0";
NodeFS.mkdirSync(build, { recursive: true });

console.log(`Building FluidAudio ${podspec.version}: ${swiftSources.length} Swift files`);
for (const file of cSources) {
  run("xcrun", [
    "clang",
    "-c",
    "-target",
    target,
    "-I",
    machInclude,
    file,
    "-o",
    NodePath.join(build, `${NodePath.basename(file, ".c")}.o`),
  ]);
}
run("xcrun", [
  "swiftc",
  "-swift-version",
  "6",
  "-O",
  "-target",
  target,
  "-module-name",
  "FluidAudio",
  "-parse-as-library",
  "-emit-library",
  "-static",
  "-emit-module",
  "-emit-module-path",
  NodePath.join(build, "FluidAudio.swiftmodule"),
  "-I",
  machInclude,
  ...swiftSources,
  "-o",
  NodePath.join(build, "libFluidAudio.a"),
]);
const harness = NodePath.join(build, "parakeet-harness");
run("xcrun", [
  "swiftc",
  "-swift-version",
  "6",
  "-O",
  "-target",
  target,
  "-parse-as-library",
  "-I",
  build,
  "-I",
  machInclude,
  NodePath.join(moduleRoot, "ios/ParakeetEngine.swift"),
  NodePath.join(moduleRoot, "parakeet-harness/ParakeetHarness.swift"),
  NodePath.join(build, "libFluidAudio.a"),
  ...cSources.map((file) => NodePath.join(build, `${NodePath.basename(file, ".c")}.o`)),
  "-o",
  harness,
]);

const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parakeet-harness-"));
// Phases that must not touch the network run with networking denied by the kernel sandbox.
const offline = (args: string[]) =>
  run("sandbox-exec", ["-p", "(version 1)(allow default)(deny network*)", harness, ...args]);

run(harness, ["rule"]);
offline(["offline", NodePath.join(scratch, "offline")]);

// A registry that accepts connections and never answers keeps a download in flight to stop it.
const silent = NodeHttp.createServer(() => {});
await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
const { port } = silent.address() as { port: number };
await new Promise<void>((resolve, reject) => {
  const child = NodeChildProcess.spawn(harness, ["stop", NodePath.join(scratch, "stop")], {
    stdio: "inherit",
    env: { ...env, REGISTRY_URL: `http://127.0.0.1:${port}` },
  });
  child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`stop exited ${code}`))));
});
silent.closeAllConnections();
silent.close();

run(harness, ["download", models]);

const phrase = "The quick brown fox jumps over the lazy dog";
const fixture = NodePath.join(scratch, "fixture.wav");
run("say", ["-o", fixture, "--file-format=WAVE", "--data-format=LEI16@16000", phrase]);
offline(["transcribe", models, fixture, phrase]);

NodeFS.rmSync(scratch, { recursive: true, force: true });
console.log("Parakeet harness passed.");
