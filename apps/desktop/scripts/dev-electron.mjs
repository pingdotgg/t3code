import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  desktopDir,
  resolveDevProtocolClient,
  resolveElectronLaunchCommand,
} from "./electron-launcher.mjs";
import { acquireRunnerRecord, releaseRunnerRecord } from "./dev-runner-control.mjs";
import { devBackendPattern } from "./dev-runner-guards.mjs";
import * as DevAppCleanup from "./dev-app-cleanup.ts";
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
const backendShutdownTimeoutMs = 4_000;
const backendPollIntervalMs = 100;
const restartDebounceMs = 120;
// An app that exits on its own this soon after starting (a crash, or a copy that lost the
// single-instance lock to a window still running) is retried with backoff, then left stopped
// until the next rebuild, so the supervisor never respawns it in a loop.
const quickExitWindowMs = 10_000;
const maxQuickExits = 3;
const quickExitBackoffMs = 1_000;
// Tags our launches; the app's second-instance handler does not focus the running window for them.
const devSupervisedLaunchFlag = "--t3code-dev-supervised";
// DesktopLifecycle exits with this code in development to ask us for a relaunch.
const devRelaunchExitCode = 75;
const childTreeGracePeriodMs = 1_200;
const remoteDebuggingPort = process.env.T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT?.trim();
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone dev script has no Effect runtime.
const hostPlatform = NodeOS.platform();
const parentPid = process.ppid;
const parentWatchIntervalMs = 1_000;

// Two runners in one checkout rebuild the same launcher bundle concurrently and kill each
// other's Electron processes, so a new runner replaces the previous one.
const claim = await acquireRunnerRecord(desktopDir);
if (!claim.claimed) {
  const reason =
    claim.blocker.action === "survived"
      ? "did not exit after SIGKILL"
      : "may still own this checkout but its working directory could not be verified";
  console.error(
    `[desktop-dev] runner ${claim.blocker.pid} ${reason}. ` +
      "Stop it, or delete .electron-runtime/runner.json, then retry.",
  );
  process.exit(1);
}
for (const stoppedPid of claim.stoppedPids) {
  console.log(`[desktop-dev] stopped previous runner ${stoppedPid} for this checkout`);
}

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

if (process.ppid !== parentPid) {
  releaseRunnerRecord(desktopDir);
  process.exit(0);
}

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
// Bumped by each rebuild, so a crash recovery that started before it stands down.
let rebuildGeneration = 0;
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

// Side-by-side dev windows (each with its own T3CODE_DESKTOP_USER_DATA_DIR) keep each other.
const keepOtherDevApps = process.env.T3CODE_DESKTOP_KEEP_OTHER_DEV_APPS === "1";

// Checkout-scoped cleanup; Windows has no pgrep/pkill, as before.
function findDevApps() {
  return hostPlatform === "win32" || keepOtherDevApps
    ? Promise.resolve([])
    : DevAppCleanup.runDevAppCleanup(DevAppCleanup.findDevApps(desktopDir));
}

function terminateDevApps() {
  return hostPlatform === "win32" || keepOtherDevApps
    ? Promise.resolve()
    : DevAppCleanup.runDevAppCleanup(DevAppCleanup.terminateDevApps(desktopDir));
}

// pkill and pgrep exit 0 only when the pattern matched a process.
function matchDevBackends(command, args) {
  return (
    NodeChildProcess.spawnSync(command, [...args, "-f", "--", devBackendPattern(desktopDir)], {
      stdio: "ignore",
    })?.status === 0
  );
}

async function stopStaleDevBackends() {
  if (hostPlatform === "win32" || !matchDevBackends("pkill", ["-TERM"])) {
    return;
  }

  for (let waited = 0; waited < backendShutdownTimeoutMs; waited += backendPollIntervalMs) {
    await new Promise((resolve) => setTimeout(resolve, backendPollIntervalMs));
    if (!matchDevBackends("pgrep", [])) {
      return;
    }
  }
  matchDevBackends("pkill", ["-KILL"]);
}

function startApp() {
  if (shuttingDown || currentApp !== null) {
    return;
  }

  const electronArgs = [
    devSupervisedLaunchFlag,
    ...(remoteDebuggingPort ? [`--remote-debugging-port=${remoteDebuggingPort}`] : []),
    // e.g. --use-mock-keychain, so a test instance never touches the login keychain.
    ...(process.env.T3CODE_DESKTOP_EXTRA_ELECTRON_ARGS?.trim().split(/\s+/).filter(Boolean) ?? []),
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
    void restartAfterUnexpectedExit(reason);
  };

  app.once("error", (error) => {
    onUnexpectedEnd(`failed to start (${error?.message ?? error})`);
  });

  app.once("exit", (code, signal) => {
    if (code === devRelaunchExitCode) {
      onUnexpectedEnd(null);
      if (!shuttingDown && !expectedExits.has(app)) {
        quickExits = 0;
        scheduleRestart();
      }
      return;
    }
    const exitedAbnormally = signal !== null || code !== 0;
    onUnexpectedEnd(exitedAbnormally ? `exited (${signal ?? `code ${code}`})` : null);
  });
}

async function restartAfterUnexpectedExit(reason) {
  // The stable timer resets quickExits once an app has run quickExitWindowMs, so a nonzero count
  // here means this app died soon after starting.
  quickExits += 1;
  const generation = rebuildGeneration;
  const holders = await findDevApps();
  // A rebuild during discovery owns the restart now.
  if (generation !== rebuildGeneration || shuttingDown) {
    return;
  }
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
  if (!app) {
    // A crashed Electron is already gone, but its backend may still hold the T3 home.
    await stopStaleDevBackends();
    return;
  }

  currentApp = null;

  expectedExits.add(app);
  const exited =
    app.exitCode !== null || app.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => app.once("exit", resolve));
  app.kill("SIGTERM");
  killChildTreeByPid(app.pid, "TERM");
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise((resolve) => setTimeout(() => resolve(true), forcedShutdownTimeoutMs)),
  ]);
  if (timedOut) {
    killChildTreeByPid(app.pid, "KILL");
    app.kill("SIGKILL");
  }

  // Also catches copies no child handle points at, such as one orphaned by an earlier supervisor.
  await terminateDevApps();
  await stopStaleDevBackends();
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
        rebuildGeneration += 1;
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
  // Released only after teardown, because the teardown kills every Electron tagged with this
  // checkout and would take down a replacement runner's app.
  releaseRunnerRecord(desktopDir);

  process.exit(exitCode);
}

// Watchers start after the first cleanup so a rebuild meanwhile cannot run a second cleanup
// that kills the app this one just launched.
await terminateDevApps();
await stopStaleDevBackends();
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
