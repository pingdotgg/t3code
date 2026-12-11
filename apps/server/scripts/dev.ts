// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Standalone Node watch launcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  buildDevBundle,
  DEV_BUNDLE_ENTRY,
  isDevBundleFresh,
  startDevBundleWatcher,
} from "./devBundle.ts";

const serverDir = NodePath.resolve(import.meta.dirname, "..");
const repoRoot = NodePath.resolve(serverDir, "../..");

const devBundleEnv = process.env.T3CODE_SERVER_DEV_BUNDLE?.trim().toLowerCase();
const useDevBundle = devBundleEnv === "1" || devBundleEnv === "true";
const buildOnlyEnv = process.env.T3CODE_SERVER_DEV_BUNDLE_BUILD_ONLY?.trim().toLowerCase();
const buildOnly =
  process.argv.includes("--build-only") || buildOnlyEnv === "1" || buildOnlyEnv === "true";
const childArgs = process.argv.slice(2).filter((arg) => arg !== "--build-only");
const entry = useDevBundle ? DEV_BUNDLE_ENTRY : "src/bin.ts";

if (buildOnly) {
  const durationMs = await buildDevBundle(serverDir, repoRoot);
  console.log(`[dev] Built '${DEV_BUNDLE_ENTRY}' in ${String(durationMs)}ms`);
  process.exit(0);
}

let child: NodeChildProcess.ChildProcess | undefined;
let startedAt = 0;
let restartPending = false;
let bundling = false;
let stopping = false;
let debounce: NodeJS.Timeout | undefined;
let rolldownWatcher: { close(): Promise<void> } | undefined;
let rolldownWatcherStarting = false;
const changedPaths = new Map<string, NodeFS.WatchEventType>();

// `node --watch` cannot be used: on Windows, libuv reports NTFS last-access updates as changes,
// so merely reading a source file (or an installed dependency directory) restarted the server.
// A path counts as changed only when it is gone or written since the running server started.
// A moved-in directory counts via its rename: its files may report nothing or keep older timestamps.
const isWrittenSinceStart = ([path, event]: [string, NodeFS.WatchEventType]) => {
  try {
    const stats = NodeFS.statSync(path);
    if (stats.isDirectory()) return event === "rename" && NodeFS.lstatSync(path).isDirectory();
    return Math.max(stats.mtimeMs, stats.ctimeMs) >= startedAt;
  } catch {
    return true;
  }
};

const start = () => {
  startedAt = Date.now();
  restartPending = false;
  child = NodeChildProcess.spawn(process.execPath, [entry, ...childArgs], {
    cwd: serverDir,
    stdio: "inherit",
  });
  child.on("error", (error) => console.error(error));
  child.on("exit", (code, signal) => {
    child = undefined;
    if (stopping) {
      process.exitCode = code ?? (signal === null ? 1 : 128 + NodeOS.constants.signals[signal]);
      return;
    }
    if (restartPending && !bundling) return start();
    if (!restartPending) {
      console.log(
        `[dev] '${entry}' exited (${signal ?? code}). Waiting for file changes before restarting...`,
      );
    }
  });
};

const restartServer = (reason: string) => {
  if (stopping) return;
  console.log(`[dev] Restarting '${entry}': ${reason}`);
  if (!child) return start();
  restartPending = true;
  child.kill("SIGTERM");
};

const watchers: Array<{ close(): void }> = [];
let attachTimer: NodeJS.Immediate | undefined;

const closeFsWatchers = () => {
  clearImmediate(attachTimer);
  clearTimeout(debounce);
  debounce = undefined;
  for (const watcher of watchers.splice(0)) watcher.close();
};

const startBundledWatcher = (hasSpawnedInitial: boolean) => {
  if (rolldownWatcher || rolldownWatcherStarting || stopping) return;
  rolldownWatcherStarting = true;
  let spawnedInitial = hasSpawnedInitial;
  void startDevBundleWatcher(serverDir, repoRoot, {
    onBuildStart: () => {
      bundling = true;
    },
    onBundleReady: (durationMs) => {
      bundling = false;
      if (stopping) return;
      if (!spawnedInitial) {
        spawnedInitial = true;
        console.log(`[dev] Built '${entry}' in ${String(durationMs)}ms`);
        start();
        return;
      }
      restartServer(`rebuilt bundle in ${String(durationMs)}ms`);
    },
    onBuildError: (error) => {
      bundling = false;
      console.error(`[dev] Failed to rebuild '${entry}':`, error);
    },
  }).then(
    (watcher) => {
      rolldownWatcherStarting = false;
      if (stopping) {
        void watcher.close();
        return;
      }
      rolldownWatcher = watcher;
    },
    (error: unknown) => {
      rolldownWatcherStarting = false;
      console.error(`[dev] Failed to start bundle watcher:`, error);
    },
  );
};

const flush = () => {
  debounce = undefined;
  const [changed] = [...changedPaths].find(isWrittenSinceStart) ?? [];
  changedPaths.clear();
  if (changed === undefined || stopping || restartPending) return;
  const relative = NodePath.relative(serverDir, changed);
  if (useDevBundle) {
    // Hand off watching to Rolldown incremental watch on the first edit so cold
    // boots with a pre-built bundle avoid loading Rolldown or running a redundant build.
    closeFsWatchers();
    console.log(`[dev] Rebuilding '${entry}': ${relative} changed`);
    startBundledWatcher(true);
    return;
  }
  restartServer(`${relative} changed`);
};

const onChange = (path: string, event: NodeFS.WatchEventType) => {
  if (changedPaths.get(path) !== "rename") changedPaths.set(path, event);
  debounce ??= setTimeout(flush, 200);
};

// oxlint-disable-next-line t3code/no-global-process-runtime -- The standalone launcher has no Effect runtime.
const linux = NodeOS.platform() === "linux";
// Linux recursive watches stay on a replaced directory's old inode, so watch each directory
// itself and reattach a child whenever its name is renamed.
const watchSrc = (src: string, nested = false): { close(): void } | undefined => {
  const children = new Map<string, { close(): void }>();
  let watcher: NodeFS.FSWatcher | undefined;
  const close = () => [watcher, ...children.values()].forEach((handle) => handle?.close());
  const attach = (name: string) => {
    children.get(name)?.close();
    children.delete(name);
    const child = watchSrc(NodePath.join(src, name), true);
    if (child) children.set(name, child);
  };
  try {
    if (nested && !NodeFS.lstatSync(src, { throwIfNoEntry: false })?.isDirectory()) return;
    watcher = NodeFS.watch(src, { recursive: !linux }, (event, name) => {
      if (linux && name && event === "rename") attach(name);
      onChange(name ? NodePath.join(src, name) : src, event);
    });
    for (const name of linux ? NodeFS.readdirSync(src) : []) attach(name);
    return { close };
  } catch (error) {
    close();
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    if (linux && error instanceof Error && "code" in error && error.code === "ENOTDIR") return;
    throw error;
  }
};

const attachFsWatchers = () => {
  // Watch only each workspace package's src and package.json, never its node_modules.
  // A renamed src root keeps its watch on the old tree: reattach, or wait for the next rename if gone.
  attachTimer = setImmediate(() => {
    if (stopping) return;
    const packageDirs = [
      serverDir,
      ...NodeFS.globSync("../../packages/*/package.json", { cwd: serverDir }).map((file) =>
        NodePath.resolve(serverDir, NodePath.dirname(file)),
      ),
    ];
    for (const dir of packageDirs) {
      const src = NodePath.join(dir, "src");
      let srcWatcher = watchSrc(src);
      watchers.push(
        NodeFS.watch(dir, (event, name) => {
          if (name === "package.json") onChange(NodePath.join(dir, name), event);
          if (name !== "src" || event !== "rename") return;
          srcWatcher?.close();
          srcWatcher = watchSrc(src);
          onChange(src, event);
        }),
        { close: () => srcWatcher?.close() },
      );
    }
  });
};

const stop = (signal: NodeJS.Signals) => {
  stopping = true;
  closeFsWatchers();
  void rolldownWatcher?.close();
  if (child) child.kill(signal);
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGHUP", () => stop("SIGTERM"));

if (useDevBundle) {
  if (isDevBundleFresh(serverDir, repoRoot)) {
    start();
    attachFsWatchers();
  } else {
    console.log(`[dev] Building '${entry}'...`);
    startBundledWatcher(false);
  }
} else {
  // Spawn the server before attaching recursive watchers so Linux fs.watch setup
  // runs alongside server startup instead of delaying boot.
  start();
  attachFsWatchers();
}
