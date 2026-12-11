import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  desktopDir,
  resolveDevProtocolClient,
  resolveElectronLaunchCommand,
} from "./electron-launcher.mjs";
import { waitForResources } from "./wait-for-resources.mjs";

const devServerUrl = process.env.VITE_DEV_SERVER_URL?.trim();
if (!devServerUrl) {
  throw new Error("VITE_DEV_SERVER_URL is required for desktop development.");
}

const devServer = new URL(devServerUrl);
const port = Number.parseInt(devServer.port, 10);
if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`VITE_DEV_SERVER_URL must include an explicit port: ${devServerUrl}`);
}

const requiredFiles = [
  "dist-electron/main.cjs",
  "dist-electron/electron/WindowsForegroundFocusWorker.cjs",
  "dist-electron/preload.cjs",
  "dist-electron/snapShot/GlobalShiftShortcutWorker.cjs",
  "dist-electron/snapShot/RegionSnapShotWorker.cjs",
  "dist-electron/snapShot/SnapShotAccessibilityWorker.cjs",
  "../server/dist/bin.mjs",
];
const watchedDirectories = [
  { directory: "dist-electron", files: new Set(["main.cjs", "preload.cjs"]) },
  {
    directory: "dist-electron/electron",
    files: new Set(["WindowsForegroundFocusWorker.cjs"]),
  },
  {
    directory: "dist-electron/snapShot",
    files: new Set([
      "GlobalShiftShortcutWorker.cjs",
      "RegionSnapShotWorker.cjs",
      "SnapShotAccessibilityWorker.cjs",
    ]),
  },
  { directory: "../server/dist", files: new Set(["bin.mjs"]) },
];
const forcedShutdownTimeoutMs = 1_500;
const killWaitMs = 1_000;
const processPollMs = 100;
const restartDebounceMs = 120;
// An app that exits on its own this soon after starting (a crash, or a copy that lost the
// single-instance lock to a window still running) is retried with backoff, then left stopped
// until the next rebuild, so the supervisor never respawns it in a loop.
const quickExitWindowMs = 10_000;
const maxQuickExits = 3;
const quickExitBackoffMs = 1_000;
// Tags our launches; the app's second-instance handler does not focus the running window for them.
const devSupervisedLaunchFlag = "--t3code-dev-supervised";
const childTreeGracePeriodMs = 1_200;
const remoteDebuggingPort = process.env.T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT?.trim();
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone dev script has no Effect runtime.
const hostPlatform = NodeOS.platform();
const parentPid = process.ppid;
const parentWatchIntervalMs = 1_000;

NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(desktopDir, "scripts/build-browser-secret.mjs")],
  { stdio: "inherit" },
);
NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(desktopDir, "scripts/build-apple-speech.mjs")],
  { stdio: "inherit" },
);

await waitForResources({
  baseDir: desktopDir,
  files: requiredFiles,
  tcpHost: devServer.hostname,
  tcpPort: port,
});

const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
const devProtocolClient = resolveDevProtocolClient();
if (devProtocolClient) {
  childEnv.T3CODE_DESKTOP_APP_USER_MODEL_ID = devProtocolClient.appBundleId;
  childEnv.T3CODE_DESKTOP_PROTOCOL_REGISTRATION_MANAGED = "1";
}

let shuttingDown = false;
let restartTimer = null;
let currentApp = null;
let quickExits = 0;
let restartQueue = Promise.resolve();
const expectedExits = new WeakSet();
const watchers = [];

function killChildTreeByPid(pid, signal) {
  if (hostPlatform === "win32" || typeof pid !== "number") {
    return;
  }

  NodeChildProcess.spawnSync("pkill", [`-${signal}`, "-P", String(pid)], { stdio: "ignore" });
}

function log(message) {
  console.error(`[dev-electron] ${message}`);
}

const escapedDesktopDir = desktopDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const devAppPattern = `(^| )--t3code-dev-root=${escapedDesktopDir}( |$)`;

// Every Electron main process for this checkout, including copies no child handle points at,
// such as one left running by an earlier supervisor.
function findDevApps() {
  if (hostPlatform === "win32") {
    return [];
  }

  const result = NodeChildProcess.spawnSync("pgrep", ["-f", "--", devAppPattern], {
    encoding: "utf8",
  });
  return String(result?.stdout ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}

function signalDevApps(signal) {
  if (hostPlatform === "win32") {
    return;
  }

  NodeChildProcess.spawnSync("pkill", [`-${signal}`, "-f", "--", devAppPattern], {
    stdio: "ignore",
  });
}

async function waitForDevAppsGone(timeoutMs) {
  for (let waited = 0; ; waited += processPollMs) {
    const remaining = findDevApps();
    if (remaining.length === 0 || waited >= timeoutMs) {
      return remaining;
    }
    await new Promise((resolve) => setTimeout(resolve, processPollMs));
  }
}

// Stop every running copy of this checkout's app: TERM, then KILL whatever is still there.
async function terminateDevApps() {
  if (findDevApps().length === 0) {
    return;
  }

  signalDevApps("TERM");
  if ((await waitForDevAppsGone(forcedShutdownTimeoutMs)).length === 0) {
    return;
  }

  signalDevApps("KILL");
  const survivors = await waitForDevAppsGone(killWaitMs);
  if (survivors.length > 0) {
    log(
      `could not stop T3 Code (Dev) pid ${survivors.join(", ")}; the next launch may lose the single-instance lock`,
    );
  }
}

function startApp() {
  if (shuttingDown || currentApp !== null) {
    return;
  }

  const electronArgs = [
    devSupervisedLaunchFlag,
    ...(remoteDebuggingPort ? [`--remote-debugging-port=${remoteDebuggingPort}`] : []),
  ];
  const launchArgs = devProtocolClient
    ? electronArgs
    : [...electronArgs, `--t3code-dev-root=${desktopDir}`, "dist-electron/main.cjs"];
  const electronCommand = resolveElectronLaunchCommand(launchArgs);
  const app = NodeChildProcess.spawn(electronCommand.electronPath, electronCommand.args, {
    cwd: desktopDir,
    env: childEnv,
    stdio: "inherit",
  });

  currentApp = app;
  let settled = false;
  const stableTimer = setTimeout(() => {
    quickExits = 0;
  }, quickExitWindowMs);

  const onUnexpectedEnd = (reason) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(stableTimer);
    if (currentApp === app) {
      currentApp = null;
    }
    if (shuttingDown || expectedExits.has(app) || reason === null) {
      return;
    }
    restartAfterUnexpectedExit(reason);
  };

  app.once("error", (error) => {
    onUnexpectedEnd(`failed to start (${error?.message ?? error})`);
  });

  app.once("exit", (code, signal) => {
    const exitedAbnormally = signal !== null || code !== 0;
    onUnexpectedEnd(exitedAbnormally ? `exited (${signal ?? `code ${code}`})` : null);
  });
}

function restartAfterUnexpectedExit(reason) {
  // The stable timer resets quickExits once an app has run quickExitWindowMs, so a nonzero count
  // here means this app died soon after starting.
  quickExits += 1;
  const holders = findDevApps();
  const holderNote =
    holders.length > 0
      ? `; T3 Code (Dev) pid ${holders.join(", ")} is still running and holds the single-instance lock`
      : "";
  if (quickExits >= maxQuickExits) {
    log(
      `T3 Code (Dev) ${reason} ${quickExits} times within ${quickExitWindowMs / 1000}s of starting${holderNote}. ` +
        "Not relaunching until the next rebuild.",
    );
    return;
  }
  const delay = quickExitBackoffMs * 2 ** (quickExits - 1);
  log(`T3 Code (Dev) ${reason}${holderNote}; relaunching in ${delay / 1000}s`);
  scheduleRestart(delay);
}

async function stopApp() {
  const app = currentApp;
  currentApp = null;

  if (app) {
    expectedExits.add(app);
    const exited =
      app.exitCode !== null || app.signalCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => app.once("exit", resolve));
    signalDevApps("TERM");
    app.kill("SIGTERM");
    killChildTreeByPid(app.pid, "TERM");
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), forcedShutdownTimeoutMs)),
    ]);
    if (timedOut) {
      signalDevApps("KILL");
      killChildTreeByPid(app.pid, "KILL");
      app.kill("SIGKILL");
    }
  }

  // Also catches copies no child handle points at, such as one orphaned by an earlier supervisor.
  await terminateDevApps();
}

function scheduleRestart(delayMs = restartDebounceMs) {
  if (shuttingDown) {
    return;
  }

  if (restartTimer) {
    clearTimeout(restartTimer);
  }

  restartTimer = setTimeout(() => {
    restartTimer = null;
    restartQueue = restartQueue
      .catch(() => undefined)
      .then(async () => {
        await stopApp();
        if (!shuttingDown) {
          startApp();
        }
      });
  }, delayMs);
}

function startWatchers() {
  for (const { directory, files } of watchedDirectories) {
    const watcher = NodeFS.watch(
      NodePath.join(desktopDir, directory),
      { persistent: true },
      (_eventType, filename) => {
        if (typeof filename !== "string" || !files.has(filename)) {
          return;
        }

        // A rebuild may fix whatever made the app exit early, so it gets a fresh set of tries.
        quickExits = 0;
        scheduleRestart();
      },
    );

    watchers.push(watcher);
  }
}

function killChildTree(signal) {
  if (hostPlatform === "win32") {
    return;
  }

  NodeChildProcess.spawnSync("pkill", [`-${signal}`, "-P", String(process.pid)], {
    stdio: "ignore",
  });
}

async function shutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  for (const watcher of watchers) {
    watcher.close();
  }

  await stopApp();
  killChildTree("TERM");
  await new Promise((resolve) => {
    setTimeout(resolve, childTreeGracePeriodMs);
  });
  killChildTree("KILL");

  process.exit(exitCode);
}

// Watchers start after the first cleanup so a rebuild meanwhile cannot run a second cleanup
// that kills the app this one just launched.
await terminateDevApps();
startApp();
startWatchers();

process.once("SIGINT", () => {
  void shutdown(130);
});
process.once("SIGTERM", () => {
  void shutdown(143);
});
process.once("SIGHUP", () => {
  void shutdown(129);
});
// A parent killed without forwarding a signal leaves us reparented (to a subreaper on Linux, not
// necessarily PID 1), and nothing else would ever stop the restart loop. This only notices the
// death of our direct parent, so vite.config.ts launches us without a shell in between. Windows
// never reparents, and reading process.ppid there snapshots the process table.
if (hostPlatform !== "win32") {
  setInterval(() => {
    if (process.ppid !== parentPid) {
      void shutdown(129);
    }
  }, parentWatchIntervalMs).unref();
}
