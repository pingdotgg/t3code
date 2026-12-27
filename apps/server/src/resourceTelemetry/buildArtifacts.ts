// Inspired by npkill (https://github.com/voidcosmos/npkill) and flutterkill
// (https://github.com/akshaynexus/flutterkill), MIT, © 2025 Estefanía García Gallardo and Juan Torres Gómez.
// oxlint-disable effecttsgo/node-builtin-import -- Dirents, lstat and inode identity are required for link-safe traversal.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  HostStorageError,
  type BuildArtifactProfile,
  type HostBuildArtifactEntry,
  type HostCleanBuildArtifactsInput,
  type HostCleanBuildArtifactsResult,
  type HostScanBuildArtifactsInput,
  type HostScanBuildArtifactsResult,
} from "@t3tools/contracts/resourceTelemetry";
import { isMacTccProtectedPath } from "@t3tools/shared/macFullDiskAccess";
import * as Effect from "effect/Effect";
import {
  canChange,
  directory,
  editable,
  folderSize,
  metadata,
  within,
  type Volume,
} from "./storageFiles.ts";

const flutterPaths = new Set(
  [
    "build",
    ".dart_tool",
    "ios/Pods",
    "macos/Pods",
    "ios/.symlinks",
    "macos/.symlinks",
    "android/.gradle",
    "android/build",
    "android/app/build",
    "android/.cxx",
    "android/app/.cxx",
    "linux/flutter/ephemeral",
    "windows/flutter/ephemeral",
    "macos/Flutter/ephemeral",
    "ios/Flutter/ephemeral",
  ].map((path) => NodePath.normalize(path)),
);
const targets = {
  flutter: [...flutterPaths].map((path) => NodePath.basename(path)),
  node: [
    "node_modules",
    ".next",
    ".nuxt",
    ".angular",
    ".svelte-kit",
    ".vite",
    ".nx",
    ".turbo",
    ".parcel-cache",
    ".eslintcache",
    ".esbuild",
    ".cache",
    "coverage",
    ".nyc_output",
    ".jest",
    ".swc",
    "storybook-static",
    ".docusaurus",
  ],
  rust: ["target"],
  android: [".gradle", ".cxx", "externalNativeBuild"],
  aosp: ["out"],
  python: [".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"],
} satisfies Record<BuildArtifactProfile, string[]>;
const markers = {
  flutter: ["pubspec.yaml"],
  node: ["package.json"],
  rust: ["Cargo.toml"],
  android: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"],
  python: ["pyproject.toml", "requirements.txt", "setup.py"],
};
const lockfiles = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];
const levels = { flutter: 3, node: 1, rust: 1, android: 2, python: Infinity };
const profiles = Object.keys(targets) as BuildArtifactProfile[];
const names = new Set(Object.values(targets).flat());
const MAX_ROOTS = 500;
const MAX_RESULTS = 500;
const excluded = /^(?:\.git|\.repo|\.Trash(?:-\d+)?|\$recycle\.bin)$/i;

function allowed(file: string) {
  return (
    NodePath.isAbsolute(file) &&
    NodePath.resolve(file) === file &&
    !/^\/(proc|sys|dev)(\/|$)/.test(file) &&
    !file.split(NodePath.sep).some((part) => excluded.test(part))
  );
}

async function isAndroidSourceTree(root: string, outDir: string) {
  const file = async (path: string) => (await metadata(NodePath.join(root, path)))?.isFile();
  const dir = async (path: string) => (await metadata(NodePath.join(root, path)))?.isDirectory();
  const outFile = async (path: string) => (await metadata(NodePath.join(outDir, path)))?.isFile();
  const outSubdir = async (path: string) =>
    (await metadata(NodePath.join(outDir, path)))?.isDirectory();
  return (
    ((await dir("build")) &&
      ((await file("build/envsetup.sh")) ||
        ((await dir("build/soong")) && (await file("build/soong/soong_ui.bash"))))) ||
    ((await dir(".repo")) &&
      (await file(".repo/manifest.xml")) &&
      ((await outSubdir("soong")) ||
        (await outSubdir("target/product")) ||
        (await outFile("build_date.txt")))) ||
    ((await file("Makefile")) && (await file("Kconfig")) && (await dir("arch")))
  );
}

async function match(file: string, root: string, enabled = profiles) {
  const name = NodePath.basename(file);
  for (const profile of enabled) {
    if (!targets[profile].includes(name)) continue;
    let projectPath = NodePath.dirname(file);
    if (profile === "aosp") {
      if (within(root, projectPath) && (await isAndroidSourceTree(projectPath, file)))
        return { profile, projectPath };
      continue;
    }
    const files = name === "node_modules" ? [...markers.node, ...lockfiles] : markers[profile];
    for (let level = 1; level <= levels[profile] && within(root, projectPath); level++) {
      if (profile !== "flutter" || flutterPaths.has(NodePath.relative(projectPath, file))) {
        for (const marker of files) {
          if ((await metadata(NodePath.join(projectPath, marker)))?.isFile()) {
            return { profile, projectPath };
          }
        }
      }
      if (projectPath === root || NodePath.dirname(projectPath) === projectPath) break;
      projectPath = NodePath.dirname(projectPath);
    }
  }
  return null;
}

async function insideArtifact(file: string, volume: Volume) {
  for (
    let parent = NodePath.dirname(file);
    parent !== volume.mount && NodePath.dirname(parent) !== parent && within(volume.mount, parent);
    parent = NodePath.dirname(parent)
  ) {
    const name = NodePath.basename(parent);
    if (name === "node_modules" || (names.has(name) && (await match(parent, volume.mount))))
      return true;
  }
  return false;
}

async function measure(volume: Volume, file: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (file === NodePath.join(volume.home, ".cache")) return null;
  const info = await NodeFSP.lstat(file, { bigint: true });
  if (
    (!info.isDirectory() && NodePath.basename(file) !== ".eslintcache") ||
    !(await canChange(volume, file, info))
  )
    return null;
  const size = info.isDirectory()
    ? await folderSize(volume, file, AbortSignal.any([signal, AbortSignal.timeout(45_000)]))
    : { bytes: Number(info.size), partial: false };
  signal.throwIfAborted();
  return size.partial ? null : { info, bytes: size.bytes };
}

export async function scanBuildArtifacts(
  volumes: readonly Volume[],
  input: HostScanBuildArtifactsInput,
  signal: AbortSignal,
): Promise<HostScanBuildArtifactsResult> {
  const entries: HostBuildArtifactEntry[] = [];
  const scannedRoots: string[] = [];
  const seen = new Set<string>();
  const enabled = profiles.filter((profile) => input.profiles.includes(profile));
  const disabled = profiles.filter((profile) => !input.profiles.includes(profile));
  const deadline = AbortSignal.timeout(120_000);
  const stop = AbortSignal.any([signal, deadline]);
  let remaining = 150_000;
  let skippedCount = 0;
  let truncated = false;
  const roots = [...new Set(input.roots)];
  signal.throwIfAborted();
  const maxDepth = Math.min(input.maxDepth ?? 12, 24);
  function done() {
    signal.throwIfAborted();
    if (deadline.aborted || remaining <= 0 || entries.length >= MAX_RESULTS) {
      truncated = true;
      return true;
    }
    return false;
  }
  const key = (file: string, volume: Volume) =>
    volume.platform === "win32" ? file.toLowerCase() : file;
  async function visit(
    volume: Volume,
    root: string,
    dir: string,
    depth: number,
    boundaries: Set<string>,
  ) {
    try {
      // A single AOSP source subtree can exhaust the scan budget before we reach its sibling out/.
      const children: string[] = [];
      for await (const entry of await NodeFSP.opendir(dir)) {
        if (done()) return;
        remaining--;
        if (
          entry.isSymbolicLink() ||
          excluded.test(entry.name) ||
          (!entry.isDirectory() && entry.name !== ".eslintcache")
        )
          continue;
        const file = NodePath.join(dir, entry.name);
        if (boundaries.has(key(file, volume))) continue;
        if (
          volume.platform === "darwin" &&
          volume.fullDiskAccess === false &&
          !isMacTccProtectedPath(root, volume.home) &&
          isMacTccProtectedPath(file, volume.home)
        ) {
          skippedCount++;
          continue;
        }
        try {
          if (names.has(entry.name)) {
            const project = await match(file, root, enabled);
            if (project) {
              if (seen.has(file)) continue;
              const size = await measure(volume, file, stop);
              if (!size) {
                skippedCount++;
                continue;
              }
              const workspace = await NodeFSP.lstat(project.projectPath);
              seen.add(file);
              entries.push({
                ...project,
                path: file,
                name: entry.name,
                projectName: NodePath.basename(project.projectPath) || project.projectPath,
                sizeBytes: size.bytes,
                lastModifiedAt: workspace.mtimeMs,
              });
              continue;
            }
            // Disabled profiles still prune dependency trees.
            if (entry.name === "node_modules" || (await match(file, root, disabled))) continue;
          }
          if (!entry.isDirectory()) continue;
          if (depth >= maxDepth) {
            truncated = true;
            continue;
          }
          children.push(file);
        } catch {
          skippedCount++;
        }
      }
      for (const child of children) {
        if (done()) return;
        await visit(volume, root, child, depth + 1, boundaries);
      }
    } catch {
      skippedCount++;
    }
  }
  for (const root of roots.slice(0, MAX_ROOTS)) {
    if (done() || !enabled.length) break;
    const volume = volumes.find((v) => within(v.mount, root));
    if (!volume || !allowed(root)) {
      skippedCount++;
      continue;
    }
    // On the system disk storage edits are restricted to the user's home.
    const start =
      root === volume.mount && NodePath.parse(volume.home).root === root ? volume.home : root;
    try {
      await directory(volume, start);
      if (
        NodePath.basename(start) === "node_modules" ||
        (await insideArtifact(start, volume)) ||
        (names.has(NodePath.basename(start)) && (await match(start, volume.mount)))
      ) {
        skippedCount++;
        continue;
      }
    } catch {
      skippedCount++;
      continue;
    }
    scannedRoots.push(start);
    const boundaries = new Set(
      [...volume.privatePaths, ...volume.mounts, "/proc", "/dev", "/sys"].map((path) =>
        key(path, volume),
      ),
    );
    await visit(volume, start, start, 0, boundaries);
  }
  signal.throwIfAborted();
  return {
    entries,
    scannedRoots,
    truncated: truncated || roots.length > MAX_ROOTS || deadline.aborted,
    skippedCount,
    totalBytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
  };
}

async function inspect(volume: Volume, file: string, signal: AbortSignal) {
  if (!allowed(file) || !names.has(NodePath.basename(file)) || !editable(volume, file)) return null;
  if (
    (await NodeFSP.realpath(file)) !== file ||
    (await insideArtifact(file, volume)) ||
    !(await match(file, volume.mount))
  )
    return null;
  return measure(volume, file, signal);
}

export const cleanBuildArtifacts = Effect.fn("HostStorage.cleanArtifacts")(function* (
  volumes: readonly Volume[],
  input: HostCleanBuildArtifactsInput,
  recycle: (file: string, directory: boolean) => Effect.Effect<void, HostStorageError>,
  beforeChange?: Effect.Effect<void, HostStorageError>,
): Effect.fn.Return<HostCleanBuildArtifactsResult, HostStorageError> {
  const deletedPaths: string[] = [];
  const failed: { path: string; error: string }[] = [];
  let reclaimedBytes = 0;
  for (const file of new Set(input.paths)) {
    const volume = volumes.find((v) => within(v.mount, file));
    const candidate =
      volume &&
      (yield* Effect.promise((signal) => inspect(volume, file, signal).catch(() => null)));
    if (!volume || !candidate) {
      failed.push({ path: file, error: "Protected, changed or unrecognized build artifact." });
      continue;
    }
    if (beforeChange) yield* beforeChange;
    const remove = Effect.gen(function* () {
      const directory = candidate.info.isDirectory();
      yield* Effect.tryPromise({
        try: async () => {
          const info = await NodeFSP.lstat(file, { bigint: true });
          if (
            info.dev !== candidate.info.dev ||
            info.ino !== candidate.info.ino ||
            info.ctimeNs !== candidate.info.ctimeNs ||
            !(await canChange(volume, file, info)) ||
            (await insideArtifact(file, volume)) ||
            !(await match(file, volume.mount))
          )
            throw new HostStorageError({ message: "Artifact changed." });
          if (input.mode === "permanent") await NodeFSP.rm(file, { recursive: directory });
        },
        catch: () =>
          new HostStorageError({ message: "Could not remove this artifact. Scan again." }),
      });
      if (input.mode !== "permanent") yield* recycle(file, directory);
    });
    const error = yield* remove.pipe(
      Effect.match({ onSuccess: () => null, onFailure: (error) => error.message }),
      Effect.uninterruptible,
    );
    if (error) failed.push({ path: file, error });
    else {
      deletedPaths.push(file);
      reclaimedBytes += candidate.bytes;
    }
  }
  return { deletedPaths, failed, reclaimedBytes };
});
