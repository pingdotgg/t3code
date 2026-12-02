// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off - Standalone Node watch launcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const serverDir = NodePath.resolve(import.meta.dirname, "..");
const entry = "src/bin.ts";
const packageDirs = [
  serverDir,
  ...NodeFS.globSync("../../packages/*/package.json", { cwd: serverDir }).map((file) =>
    NodePath.resolve(serverDir, NodePath.dirname(file)),
  ),
];

let child: NodeChildProcess.ChildProcess | undefined;
let startedAt = 0;
let restartPending = false;
let stopping = false;
let debounce: NodeJS.Timeout | undefined;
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
  child = NodeChildProcess.spawn(process.execPath, [entry, ...process.argv.slice(2)], {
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
    if (restartPending) return start();
    console.log(
      `[dev] '${entry}' exited (${signal ?? code}). Waiting for file changes before restarting...`,
    );
  });
};

const flush = () => {
  debounce = undefined;
  const [changed] = [...changedPaths].find(isWrittenSinceStart) ?? [];
  changedPaths.clear();
  if (changed === undefined || stopping || restartPending) return;
  console.log(`[dev] Restarting '${entry}': ${NodePath.relative(serverDir, changed)} changed`);
  if (!child) return start();
  restartPending = true;
  child.kill("SIGTERM");
};

const onChange = (path: string, event: NodeFS.WatchEventType) => {
  if (changedPaths.get(path) !== "rename") changedPaths.set(path, event);
  debounce ??= setTimeout(flush, 200);
};

// oxlint-disable-next-line t3code/no-global-process-runtime -- The standalone launcher has no Effect runtime.
const linux = NodeOS.platform() === "linux";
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
    if (nested) {
      const entry = NodeFS.lstatSync(src, { throwIfNoEntry: false });
      if (entry?.isFile() || entry?.isSymbolicLink()) {
        try {
          if (entry.isSymbolicLink() && !NodeFS.statSync(src, { throwIfNoEntry: false })?.isFile())
            return;
          watcher = NodeFS.watch(src, (event) => onChange(src, event));
          return { close };
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            (error.code === "EACCES" || error.code === "ELOOP")
          )
            return;
          throw error;
        }
      }
      if (!entry?.isDirectory()) return;
    }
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

// Watch only each workspace package's src and package.json, never its node_modules.
// A renamed src root keeps its watch on the old tree: reattach, or wait for the next rename if gone.
const watchers = packageDirs.flatMap((dir) => {
  const src = NodePath.join(dir, "src");
  let srcWatcher = watchSrc(src);
  return [
    NodeFS.watch(dir, (event, name) => {
      if (name === "package.json") onChange(NodePath.join(dir, name), event);
      if (name !== "src" || event !== "rename") return;
      srcWatcher?.close();
      srcWatcher = watchSrc(src);
      onChange(src, event);
    }),
    { close: () => srcWatcher?.close() },
  ];
});

const stop = (signal: NodeJS.Signals) => {
  stopping = true;
  clearTimeout(debounce);
  for (const watcher of watchers) watcher.close();
  if (child) child.kill(signal);
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGHUP", () => stop("SIGTERM"));

start();
