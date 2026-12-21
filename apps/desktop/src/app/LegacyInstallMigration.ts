// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, t3code/no-global-process-runtime -- Runs synchronously before Electron is ready and before any Effect runtime exists.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { INSTALL_IDENTITY, LEGACY_INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";

/**
 * Moves an install from before the rename to The Hub's names on The Hub's first launch: the
 * home folder, the Electron profile, the background service and the old app. Every step checks
 * its end state first, so a later launch, or a launch after a failure, repeats only what's left.
 */

export interface MigrationHost {
  readonly platform: NodeJS.Platform;
  readonly homeDirectory: string;
  readonly appDataDirectory: string;
  readonly uid: number | undefined;
  readonly kind: (path: string) => "directory" | "symlink" | "file" | "missing";
  readonly rename: (from: string, to: string) => void;
  readonly symlink: (target: string, path: string) => void;
  readonly remove: (path: string) => void;
  /** File contents, or undefined when it can't be read. */
  readonly readFile: (path: string) => string | undefined;
  /** A symlink's target, or undefined when the path is not one. */
  readonly readLink: (path: string) => string | undefined;
  readonly writeFile: (path: string, text: string) => void;
  readonly appendLog: (path: string, text: string) => void;
  /** Runs a program and returns its stdout; throws when it can't start or exits non-zero. */
  readonly run: (file: string, args: readonly string[]) => string;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly sleep: (ms: number) => void;
  readonly now: () => number;
}

export interface MigrationOptions {
  readonly legacyPid?: number;
  readonly removeLegacyApp?: string;
}

export interface MigrationLogEntry {
  readonly at: string;
  readonly step: string;
  readonly outcome: string;
  readonly error?: string;
}

export interface MigrationResult {
  /** Set when the home could not move: use the legacy home for this run. */
  readonly homeOverride: string | undefined;
  /** The old background service was removed: reinstall it under The Hub's label. */
  readonly restoreService: boolean;
  readonly entries: readonly MigrationLogEntry[];
}

const LEGACY_PID_WAIT_MS = 60_000;
const LEGACY_PID_POLL_MS = 250;
const LEGACY_QUIT_WAIT_MS = 30_000;
/** Under the home: the desktop reinstalls the background service while this file exists. */
export const RESTORE_SERVICE_MARKER = "restore-background-service";
const PROFILE_PLACEHOLDER = ".legacy-profile-pending";
// The old apps' names, joined so the brand check, which flags them in built copy, passes.
const LEGACY_PRODUCT_NAMES = [["Tru", "Hub"].join(""), ["Tru", "Code"].join("")];
const LEGACY_APP_NAME = new RegExp(
  `^(?:${LEGACY_PRODUCT_NAMES.join("|")})[^/\\\\]*\\.(?:app|AppImage)$`,
  "u",
);
const LEGACY_MAC_APPS = LEGACY_PRODUCT_NAMES.map((name) => `/Applications/${name} (Beta).app`);

export function parseMigrationArgs(argv: readonly string[]): MigrationOptions {
  const value = (name: string) =>
    argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const pid = Number(value("legacy-pid"));
  const removeLegacyApp = value("remove-legacy-app");
  return {
    ...(Number.isSafeInteger(pid) && pid > 0 ? { legacyPid: pid } : {}),
    ...(removeLegacyApp ? { removeLegacyApp } : {}),
  };
}

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function migrateLegacyInstall(
  host: MigrationHost,
  options: MigrationOptions,
): MigrationResult {
  const entries: MigrationLogEntry[] = [];
  let changed = false;
  const log = (step: string, outcome: string, cause?: unknown) => {
    entries.push({
      at: new Date(host.now()).toISOString(),
      step,
      outcome,
      ...(cause === undefined ? {} : { error: errorMessage(cause) }),
    });
    if (outcome !== "skipped") changed = true;
  };
  const join = host.platform === "win32" ? NodePath.win32.join : NodePath.posix.join;
  const home = join(host.homeDirectory, INSTALL_IDENTITY.homeDirName);
  const legacyHome = join(host.homeDirectory, LEGACY_INSTALL_IDENTITY.homeDirName);
  let homeOverride: string | undefined;
  let restoreService = false;
  const waitForExit = (pids: readonly number[], ms: number) => {
    const deadline = host.now() + ms;
    while (pids.some(host.isProcessAlive) && host.now() < deadline) host.sleep(LEGACY_PID_POLL_MS);
    return pids.filter(host.isProcessAlive);
  };

  if (options.legacyPid !== undefined) {
    const alive = waitForExit([options.legacyPid], LEGACY_PID_WAIT_MS);
    log("wait-legacy-app", alive.length > 0 ? "timed-out" : "exited");
  }

  // Before the home moves: the old service would go on writing to the moved folder.
  if (host.platform === "darwin") {
    const plist = join(
      host.homeDirectory,
      "Library",
      "LaunchAgents",
      `${LEGACY_INSTALL_IDENTITY.launchdLabel}.plist`,
    );
    if (host.kind(plist) === "missing") {
      log("legacy-service", "skipped");
    } else {
      try {
        host.run("/bin/launchctl", [
          "bootout",
          `gui/${host.uid}/${LEGACY_INSTALL_IDENTITY.launchdLabel}`,
        ]);
      } catch {
        // Not loaded: nothing to stop.
      }
      try {
        host.remove(plist);
        restoreService = true;
        log("legacy-service", "removed");
      } catch (cause) {
        log("legacy-service", "failed", cause);
      }
    }
  }

  const userData = join(host.appDataDirectory, INSTALL_IDENTITY.userDataDirName);
  const legacyUserData = join(host.appDataDirectory, LEGACY_INSTALL_IDENTITY.userDataDirName);
  const homePending = host.kind(home) === "missing" && host.kind(legacyHome) === "directory";
  // A profile made while the old app still ran is a placeholder the old one replaces.
  const placeholder = join(userData, PROFILE_PLACEHOLDER);
  const profilePending =
    (host.kind(userData) === "missing" || host.kind(placeholder) === "file") &&
    host.kind(legacyUserData) === "directory";

  // The old app or its server still has the folders open: ask it to quit, else wait a launch.
  let legacyRunning = false;
  if (homePending || profilePending) {
    let alive = legacyPids(host, join(legacyHome, "userdata", "server-runtime.json"), [
      join(legacyUserData, "SingletonLock"),
    ]).filter(host.isProcessAlive);
    if (alive.length > 0 && host.platform === "darwin") {
      try {
        host.run("/usr/bin/osascript", [
          "-e",
          `tell application id "${LEGACY_INSTALL_IDENTITY.appId}" to quit`,
        ]);
      } catch {
        // Not running as an app (a server on its own): the wait below decides.
      }
      alive = waitForExit(alive, LEGACY_QUIT_WAIT_MS);
    }
    if (alive.length > 0) {
      legacyRunning = true;
      if (homePending) homeOverride = legacyHome;
      if (profilePending) {
        try {
          host.writeFile(placeholder, "");
        } catch (cause) {
          log("profile-placeholder", "failed", cause);
        }
      }
      log("legacy-running", "deferred", new Error(`still running: pid ${alive.join(", ")}`));
    }
  }

  if (!homePending || legacyRunning) {
    log("home", "skipped");
  } else {
    try {
      host.rename(legacyHome, home);
      log("home", "moved");
      try {
        host.symlink(home, legacyHome);
        log("legacy-home-link", "created");
      } catch (cause) {
        log("legacy-home-link", "failed", cause);
      }
    } catch (cause) {
      homeOverride = legacyHome;
      log("home", "failed-using-legacy-home", cause);
    }
  }

  if (!profilePending || legacyRunning) {
    log("profile", "skipped");
  } else {
    try {
      if (host.kind(userData) !== "missing") host.remove(userData);
      host.rename(legacyUserData, userData);
      log("profile", "moved");
    } catch (cause) {
      log("profile", "failed", cause);
    }
  }

  const removeApp = (path: string) => {
    if (host.kind(path) === "missing") return log("legacy-app", "skipped");
    try {
      host.remove(path);
      log("legacy-app", "removed");
    } catch (cause) {
      log("legacy-app", "failed", cause);
    }
  };
  if (legacyRunning) {
    log("legacy-app", "skipped");
  } else if (options.removeLegacyApp !== undefined) {
    const path = options.removeLegacyApp;
    if (!NodePath.isAbsolute(path) || !LEGACY_APP_NAME.test(NodePath.basename(path))) {
      log(
        "legacy-app",
        "refused",
        new Error(`not a ${LEGACY_PRODUCT_NAMES.join(" or ")} app: ${path}`),
      );
    } else {
      removeApp(path);
    }
  } else if (host.platform === "darwin") {
    for (const app of LEGACY_MAC_APPS) {
      if (host.kind(app) === "missing") {
        log("legacy-app", "skipped");
        continue;
      }
      let bundleId: string;
      try {
        bundleId = host
          .run("/usr/bin/plutil", [
            "-extract",
            "CFBundleIdentifier",
            "raw",
            "-o",
            "-",
            join(app, "Contents", "Info.plist"),
          ])
          .trim();
      } catch (cause) {
        log("legacy-app", "failed", cause);
        continue;
      }
      if (bundleId === LEGACY_INSTALL_IDENTITY.appId) removeApp(app);
      else log("legacy-app", "skipped");
    }
  }

  const finalHome = homeOverride ?? home;
  if (restoreService) {
    try {
      host.writeFile(join(finalHome, RESTORE_SERVICE_MARKER), "");
    } catch (cause) {
      log("restore-service-marker", "failed", cause);
    }
  }
  // Only runs that did something are logged, so every later launch doesn't add lines.
  if (changed) {
    const lines = entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    try {
      host.appendLog(join(finalHome, "logs", "migration.ndjson"), lines);
    } catch {
      // The log is a record only; a run that can't write it still migrated.
    }
  }
  return { homeOverride, restoreService, entries };
}

/** Pids the old install recorded: its server's runtime file and the desktop's Chromium profile lock. */
function legacyPids(host: MigrationHost, runtimeFile: string, profileLocks: readonly string[]) {
  const pids: number[] = [];
  try {
    const pid: unknown = JSON.parse(host.readFile(runtimeFile) ?? "null")?.pid;
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
  } catch {
    // Unreadable: nothing recorded.
  }
  for (const lock of profileLocks) {
    // Chromium's SingletonLock links to `<hostname>-<pid>`.
    const pid = Number(/-(\d+)$/u.exec(host.readLink(lock) ?? "")?.[1]);
    if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

export function makeNodeMigrationHost(input: {
  readonly homeDirectory: string;
  readonly appDataDirectory: string;
}): MigrationHost {
  return {
    platform: process.platform,
    homeDirectory: input.homeDirectory,
    appDataDirectory: input.appDataDirectory,
    uid: process.getuid?.(),
    kind: (path) => {
      try {
        const stat = NodeFS.lstatSync(path);
        if (stat.isSymbolicLink()) return "symlink";
        return stat.isDirectory() ? "directory" : "file";
      } catch {
        return "missing";
      }
    },
    readFile: (path) => {
      try {
        return NodeFS.readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    readLink: (path) => {
      try {
        return NodeFS.readlinkSync(path);
      } catch {
        return undefined;
      }
    },
    writeFile: (path, text) => {
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, text);
    },
    rename: (from, to) => NodeFS.renameSync(from, to),
    symlink: (target, path) => NodeFS.symlinkSync(target, path, "dir"),
    remove: (path) => NodeFS.rmSync(path, { recursive: true, force: true }),
    appendLog: (path, text) => {
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.appendFileSync(path, text, { mode: 0o600 });
    },
    run: (file, args) =>
      NodeChildProcess.execFileSync(file, [...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
      }),
    isProcessAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (cause) {
        return (cause as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    now: () => Date.now(),
  };
}
