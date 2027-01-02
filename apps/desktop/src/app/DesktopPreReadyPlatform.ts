// oxlint-disable effecttsgo/node-builtin-import -- pre-ready Electron setup reads settings, prepares the Linux desktop entry, and asks Hyprland for its version synchronously before app services are available.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEarlyElectronStartup from "./DesktopEarlyElectronStartup.ts";
import type { DesktopWaylandOutputWorkerData } from "./DesktopWaylandOutputWorker.ts";
import { trimmedString, xdgBaseDirectory } from "./DesktopConfig.ts";
import { resolveDesktopAppBranding } from "./DesktopEnvironment.ts";
import {
  appImageUrlHandlerPath,
  executableLinkPath,
  isGeneratedUrlHandlerDesktopEntry,
  needsExecQuoting,
  renderAppImageUrlHandler,
  renderUrlHandlerDesktopEntry,
  replacedVersionedAppImagePath,
} from "./DesktopLinuxUrlHandler.ts";
import { resolveDesktopBaseDir } from "./DesktopStatePaths.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";

export interface DesktopPreReadyCommandLineReader {
  readonly hasSwitch: (switchName: string) => boolean;
  readonly getSwitchValue: (switchName: string) => string;
}

function readCommandLineSwitchValue(
  commandLine: DesktopPreReadyCommandLineReader,
  switchName: string,
): string | null {
  if (!commandLine.hasSwitch(switchName)) {
    return null;
  }

  const value = commandLine.getSwitchValue(switchName).trim();
  return value.length > 0 ? value : null;
}

// Chromium aborts this process, and the server with it, once the GPU process keeps crashing in the last
// fallback mode. The switch also stops the fallback to software rendering, so it must wait for that mode.
function keepAliveAfterLastGpuFallback(_event: Electron.Event, details: Electron.Details): void {
  if (details.type !== "GPU") return;
  // Rejects only in the last mode, where Chromium blocks GPU access. Feature statuses can't tell: they
  // read as disabled in software GL too until its GPU process has started.
  Electron.app.getGPUInfo("basic").catch(() => {
    Electron.app.off("child-process-gone", keepAliveAfterLastGpuFallback);
    Electron.app.commandLine.appendSwitch("disable-gpu-process-crash-limit");
  });
}

// Until the compositor advertises an output, Chromium's Wayland setup spins on this thread before
// ready, and its platform is already fixed. Only another thread can notice and replace the process.
function watchForWaylandWithoutOutputs(isDevelopment: boolean): void {
  // Chromium uses an inherited WAYLAND_SOCKET instead of the named one, and it can't be shared.
  if (process.env.WAYLAND_SOCKET) return;
  try {
    const worker = new NodeWorkerThreads.Worker(
      NodePath.join(__dirname, "app", "DesktopWaylandOutputWorker.cjs"),
      {
        workerData: {
          args: process.argv.slice(1),
          // The dev runner owns restarts of the dev app.
          canRestart: Boolean(process.env.DISPLAY) && !isDevelopment,
        } satisfies DesktopWaylandOutputWorkerData,
      },
    );
    worker.unref();
    worker.on("error", () => undefined);
    Electron.app.once("ready", () => void worker.terminate());
  } catch {}
}

// Chromium sets NO_AT_BRIDGE=1 here before ready so its own GTK skips the accessibility bridge.
// GTK reads it once, so by ready the launch value can return for the server and relaunches to inherit.
function restoreAccessibilityBridgeAfterReady(): void {
  const launchValue = process.env.NO_AT_BRIDGE;
  Electron.app.once("ready", () => {
    if (launchValue === undefined) delete process.env.NO_AT_BRIDGE;
    else process.env.NO_AT_BRIDGE = launchValue;
  });
}

export const resolveEarlyLinuxElectronOptionsFromProcess = (
  homeDirectory: string,
): DesktopEarlyElectronStartup.EarlyLinuxElectronOptions =>
  DesktopEarlyElectronStartup.resolveEarlyLinuxElectronOptions({
    env: process.env,
    homeDirectory,
    joinPath: NodePath.posix.join,
    readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
  });

export class DesktopPreReadyElectronOptions extends Context.Service<
  DesktopPreReadyElectronOptions,
  {
    readonly linux: DesktopEarlyElectronStartup.EarlyLinuxElectronOptions | null;
    readonly linuxPasswordStoreCommandLine: string | null;
    /** Call before a launch that lost the single-instance lock exits, which it does before ready. */
    readonly completeForwardedLaunch: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopPreReadyPlatform/DesktopPreReadyElectronOptions") {}

function isX11UrlLaunch(scheme: string): boolean {
  // Electron resolves this switch before JavaScript runs, also when both display variables are set.
  return (
    Electron.app.commandLine.getSwitchValue("ozone-platform") === "x11" &&
    process.argv.some((arg) => arg.toLowerCase().startsWith(`${scheme}://`))
  );
}

// Electron leaves X11 launches busy until timeout. GDK took the startup ID out of the environment
// when it loaded, so only a GDK display can complete the launch.
async function completeX11Startup(): Promise<void> {
  try {
    const koffi = await import("koffi");
    const gdk = koffi.load(null);
    const display =
      gdk.func("void *gdk_display_get_default()")() ??
      // Before ready there is no display yet.
      gdk.func("void *gdk_display_open(const char *)")(process.env.DISPLAY);
    if (!display) return;
    gdk.func("void gdk_display_notify_startup_complete(void *, const char *)")(display, null);
    gdk.func("void gdk_display_flush(void *)")(display);
  } catch {
    // Some Electron builds do not expose GDK symbols.
  }
}

function completeX11StartupOnFirstShow(): void {
  const onWindowCreated = (_event: Electron.Event, window: Electron.BrowserWindow) => {
    window.once("show", () => {
      Electron.app.off("browser-window-created", onWindowCreated);
      void completeX11Startup();
    });
  };
  Electron.app.on("browser-window-created", onWindowCreated);
}

const LinuxDesktopEntryConfig = Config.all({
  xdgDataHome: xdgBaseDirectory("XDG_DATA_HOME"),
  xdgDataDirs: Config.String("XDG_DATA_DIRS").pipe(Config.option),
  t3Home: trimmedString("T3CODE_HOME"),
  launcherPath: trimmedString("T3CODE_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  // electron-updater sets this on the AppImage it relaunches after installing an update.
  relaunchedByUpdater: trimmedString("APPIMAGE_SILENT_INSTALL"),
});

// The portal may be reading the live entry, and most launches leave it unchanged.
function replaceFileIfChanged(path: string, contents: string): void {
  try {
    if (NodeFS.readFileSync(path, "utf8") === contents) return;
  } catch {}
  const staging = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(staging, contents, "utf8");
  NodeFS.renameSync(staging, path);
}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  return yield* Effect.sync((): DesktopPreReadyElectronOptions["Service"] => {
    Electron.app.on("child-process-gone", keepAliveAfterLastGpuFallback);
    const linuxPasswordStoreCommandLine =
      platform === "linux"
        ? readCommandLineSwitchValue(Electron.app.commandLine, "password-store")
        : null;
    const linux =
      platform === "linux" ? resolveEarlyLinuxElectronOptionsFromProcess(homeDirectory) : null;

    const x11UrlLaunch =
      linux !== null && isX11UrlLaunch(ElectronProtocol.getDesktopScheme(linux.isDevelopment));

    if (linux !== null) {
      restoreAccessibilityBridgeAfterReady();
      if (x11UrlLaunch) completeX11StartupOnFirstShow();
      if (linux.passwordStore !== null && linuxPasswordStoreCommandLine === null) {
        Electron.app.commandLine.appendSwitch("password-store", linux.passwordStore);
      }
    }

    // Chromium keeps only the last --disable-features value, so pass the merged list.
    const disableFeatures = DesktopEarlyElectronStartup.resolveDisableFeaturesSwitch({
      platform,
      env: process.env,
      ozonePlatform: readCommandLineSwitchValue(Electron.app.commandLine, "ozone-platform"),
      enableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "enable-features"),
      disableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "disable-features"),
      readHyprctlVersionJson: () =>
        NodeChildProcess.execFileSync("hyprctl", ["version", "-j"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 1000,
          maxBuffer: 64 * 1024,
        }),
    });
    if (disableFeatures !== null) {
      Electron.app.commandLine.appendSwitch("disable-features", disableFeatures);
    }

    return {
      linux,
      linuxPasswordStoreCommandLine,
      completeForwardedLaunch: x11UrlLaunch ? Effect.promise(completeX11Startup) : Effect.void,
    };
  });
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Complete scheme privileges and switches before later layers can observe app readiness. A launch that
// loses the single-instance lock builds this too, so it must not write files the running app uses.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effect(DesktopPreReadyElectronOptions, make),
);

// Run only once the single-instance lock is held: a launch that lost it must not overwrite the running
// app's files, and exiting while the Wayland worker is still loading crashes inside Node. Must not
// yield, or Chromium starts first.
export const configureAfterSingleInstanceLock = Effect.fn(
  "desktop.electron.configureAfterSingleInstanceLock",
)(function* () {
  const { linux } = yield* DesktopPreReadyElectronOptions;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const linuxDesktopEntryConfig = yield* LinuxDesktopEntryConfig;
  yield* Effect.sync(() => {
    if (linux !== null) {
      if (readCommandLineSwitchValue(Electron.app.commandLine, "ozone-platform") === "wayland") {
        watchForWaylandWithoutOutputs(linux.isDevelopment);
      }
      DesktopEarlyElectronStartup.restoreEarlyLinuxDeviceScaleFactor({
        env: process.env,
        homeDirectory,
        joinPath: NodePath.posix.join,
        commandLine: Electron.app.commandLine,
        readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
        writeFileString: (path, value) => {
          NodeFS.mkdirSync(NodePath.posix.dirname(path), { recursive: true });
          NodeFS.writeFileSync(path, value, "utf8");
        },
      });
      const applicationsDir = NodePath.posix.join(
        Option.getOrElse(linuxDesktopEntryConfig.xdgDataHome, () =>
          NodePath.posix.join(homeDirectory, ".local", "share"),
        ),
        "applications",
      );
      const desktopEntryPath = NodePath.posix.join(applicationsDir, linux.linuxDesktopEntryName);
      const scheme = ElectronProtocol.getDesktopScheme(linux.isDevelopment);
      // A same-named entry in $XDG_DATA_HOME would override a packaged launcher, hiding it from menus.
      const hasInstalledDesktopEntry = DesktopEarlyElectronStartup.resolveXdgDataDirs(
        Option.getOrUndefined(linuxDesktopEntryConfig.xdgDataDirs),
      ).some((dataDir) => {
        const dir = NodePath.posix.join(dataDir, "applications");
        return (
          dir !== applicationsDir &&
          NodeFS.existsSync(NodePath.posix.join(dir, linux.linuxDesktopEntryName))
        );
      });
      if (hasInstalledDesktopEntry) {
        try {
          const existing = NodeFS.readFileSync(desktopEntryPath, "utf8");
          if (isGeneratedUrlHandlerDesktopEntry(existing, scheme)) {
            NodeFS.rmSync(desktopEntryPath, { force: true });
          }
        } catch {}
      } else {
        // The portal also requires a valid desktop entry. An AppImage update may
        // have removed the executable referenced by the previous launch's entry.
        try {
          NodeFS.mkdirSync(applicationsDir, { recursive: true });
          const iconPath = Electron.app.isPackaged
            ? NodePath.posix.join(
                applicationsDir,
                "..",
                "icons",
                `${linux.linuxDesktopEntryName}.png`,
              )
            : undefined;
          if (iconPath !== undefined) {
            try {
              NodeFS.mkdirSync(NodePath.posix.dirname(iconPath), { recursive: true });
              // Electron's copyFileSync from app.asar extracts to a temp file it never deletes.
              NodeFS.writeFileSync(
                iconPath,
                NodeFS.readFileSync(
                  NodePath.posix.join(
                    Electron.app.getAppPath(),
                    "apps/desktop/prod-resources/icon.png",
                  ),
                ),
              );
            } catch {}
          }
          const { appImagePath } = linuxDesktopEntryConfig;
          if (
            Option.isSome(appImagePath) &&
            Option.isNone(linuxDesktopEntryConfig.launcherPath) &&
            Option.contains(linuxDesktopEntryConfig.relaunchedByUpdater, "true")
          ) {
            try {
              const replacedPath = replacedVersionedAppImagePath({
                previousEntry: NodeFS.readFileSync(desktopEntryPath, "utf8"),
                appImagePath: appImagePath.value,
              });
              // Relative, so the pair survives a moved folder; symlink never overwrites a file.
              if (replacedPath !== null) {
                NodeFS.symlinkSync(NodePath.posix.basename(appImagePath.value), replacedPath);
              }
            } catch {}
          }
          let execTarget =
            Option.getOrUndefined(linuxDesktopEntryConfig.launcherPath) ?? process.execPath;
          if (Option.isNone(linuxDesktopEntryConfig.launcherPath) && Option.isSome(appImagePath)) {
            const handlerPath = appImageUrlHandlerPath(
              applicationsDir,
              linux.linuxDesktopEntryName,
              NodePath.posix.join,
            );
            // Keep any existing handler intact until startup registration atomically refreshes it.
            if (!NodeFS.existsSync(handlerPath)) {
              NodeFS.mkdirSync(NodePath.posix.dirname(handlerPath), { recursive: true });
              NodeFS.writeFileSync(
                handlerPath,
                renderAppImageUrlHandler({
                  appImagePath: appImagePath.value,
                  executablePath: process.execPath,
                  pid: process.pid,
                  t3Home: Option.as(
                    linuxDesktopEntryConfig.t3Home,
                    NodePath.posix.resolve(
                      resolveDesktopBaseDir({
                        homeDirectory,
                        joinPath: NodePath.posix.join,
                        t3Home: linuxDesktopEntryConfig.t3Home,
                      }),
                    ),
                  ),
                }),
                { encoding: "utf8", mode: 0o755 },
              );
            }
            execTarget = handlerPath;
          } else if (
            Option.isNone(linuxDesktopEntryConfig.launcherPath) &&
            needsExecQuoting(process.execPath)
          ) {
            // Registration creates the link after startup; reuse it so pre-ready matches the registered entry.
            const linkPath = executableLinkPath(
              applicationsDir,
              linux.linuxDesktopEntryName,
              NodePath.posix.join,
            );
            try {
              if (NodeFS.readlinkSync(linkPath) === process.execPath) execTarget = linkPath;
            } catch {}
          }
          replaceFileIfChanged(
            desktopEntryPath,
            renderUrlHandlerDesktopEntry({
              displayName: resolveDesktopAppBranding({
                isDevelopment: linux.isDevelopment,
                appVersion: Electron.app.getVersion(),
              }).displayName,
              execTarget,
              ...(iconPath === undefined ? {} : { iconPath }),
            }),
          );
        } catch {}
      }
      // Chromium caches portal identity; set it before any asynchronous initialization.
      Electron.app.setDesktopName(linux.linuxDesktopEntryName);
    }
  });
});
