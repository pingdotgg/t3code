// oxlint-disable effecttsgo/node-builtin-import -- pre-ready Electron setup reads settings, prepares the Linux desktop entry, and asks Hyprland for its version synchronously before app services are available.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEarlyElectronStartup from "./DesktopEarlyElectronStartup.ts";
import { probeWaylandOutputCount, resolveWaylandSocketPath } from "./DesktopWaylandOutputProbe.ts";
import { trimmedString } from "./DesktopConfig.ts";
import { resolveDesktopAppBranding } from "./DesktopEnvironment.ts";
import {
  appImageUrlHandlerPath,
  renderAppImageUrlHandler,
  renderUrlHandlerDesktopEntry,
  replacedVersionedAppImagePath,
} from "./DesktopLinuxUrlHandler.ts";
import { launchDetachedAppImage } from "../electron/AppImageLaunch.ts";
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

export const resolveEarlyLinuxElectronOptionsFromProcess = (
  homeDirectory: string,
): DesktopEarlyElectronStartup.EarlyLinuxElectronOptions =>
  DesktopEarlyElectronStartup.resolveEarlyLinuxElectronOptions({
    env: process.env,
    homeDirectory,
    joinPath: NodePath.posix.join,
    readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
  });

/** True when this process is already exiting, either to relaunch on X11 or with an error. */
export function exitIfWaylandHasNoOutputs(): boolean {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before any Effect runtime.
  if (process.platform !== "linux") return false;
  const startup = DesktopEarlyElectronStartup.resolveLinuxWaylandStartup({
    env: process.env,
    argv: process.argv,
    ozonePlatform: readCommandLineSwitchValue(Electron.app.commandLine, "ozone-platform"),
    countWaylandOutputs: () => {
      const socketPath = resolveWaylandSocketPath(process.env);
      return socketPath === null ? null : probeWaylandOutputCount(socketPath, 1000);
    },
  });
  switch (startup._tag) {
    case "Continue":
      return false;
    case "RelaunchWithX11": {
      // Nothing holds the single-instance or backend locks yet, so the new instance may start first.
      const appImagePath = process.env.APPIMAGE;
      if (!appImagePath) {
        Electron.app.relaunch({ args: [...startup.args] });
      } else if (!launchDetachedAppImage(appImagePath, startup.args)) {
        return exitWithStartupError(`Could not restart ${appImagePath} with --ozone-platform=x11.`);
      }
      Electron.app.exit(0);
      return true;
    }
    case "Exit":
      return exitWithStartupError(startup.message);
  }
}

function exitWithStartupError(message: string): true {
  try {
    NodeFS.writeSync(process.stderr.fd, `${message}\n`);
  } catch {}
  Electron.app.exit(1);
  return true;
}

export class DesktopPreReadyElectronOptions extends Context.Service<
  DesktopPreReadyElectronOptions,
  {
    readonly linux: DesktopEarlyElectronStartup.EarlyLinuxElectronOptions | null;
    readonly linuxPasswordStoreCommandLine: string | null;
  }
>()("@t3tools/desktop/app/DesktopPreReadyPlatform/DesktopPreReadyElectronOptions") {}

const LinuxDesktopEntryConfig = Config.all({
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  t3Home: trimmedString("T3CODE_HOME"),
  launcherPath: trimmedString("T3CODE_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  // electron-updater sets this on the AppImage it relaunches after installing an update.
  relaunchedByUpdater: trimmedString("APPIMAGE_SILENT_INSTALL"),
});

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const linuxDesktopEntryConfig = yield* LinuxDesktopEntryConfig;
  return yield* Effect.sync((): DesktopPreReadyElectronOptions["Service"] => {
    const linuxPasswordStoreCommandLine =
      platform === "linux"
        ? readCommandLineSwitchValue(Electron.app.commandLine, "password-store")
        : null;
    const linux =
      platform === "linux" ? resolveEarlyLinuxElectronOptionsFromProcess(homeDirectory) : null;

    if (linux !== null) {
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
      // The portal also requires a valid desktop entry. An AppImage update may
      // have removed the executable referenced by the previous launch's entry.
      try {
        const applicationsDir = NodePath.posix.join(
          Option.getOrElse(linuxDesktopEntryConfig.xdgDataHome, () =>
            NodePath.posix.join(homeDirectory, ".local", "share"),
          ),
          "applications",
        );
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
        const desktopEntryPath = NodePath.posix.join(applicationsDir, linux.linuxDesktopEntryName);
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
          // Only the instance holding the single-instance lock records itself, after startup.
          if (!NodeFS.existsSync(handlerPath)) {
            NodeFS.mkdirSync(NodePath.posix.dirname(handlerPath), { recursive: true });
            NodeFS.writeFileSync(
              handlerPath,
              renderAppImageUrlHandler({
                appImagePath: appImagePath.value,
                executablePath: process.execPath,
                pid: process.pid,
                t3Home: Option.map(linuxDesktopEntryConfig.t3Home, NodePath.posix.resolve),
              }),
              { encoding: "utf8", mode: 0o755 },
            );
          }
          execTarget = handlerPath;
        }
        NodeFS.writeFileSync(
          desktopEntryPath,
          renderUrlHandlerDesktopEntry({
            displayName: resolveDesktopAppBranding({
              isDevelopment: linux.isDevelopment,
              appVersion: Electron.app.getVersion(),
            }).displayName,
            execTarget,
            scheme: ElectronProtocol.getDesktopScheme(linux.isDevelopment),
            ...(iconPath === undefined ? {} : { iconPath }),
          }),
          "utf8",
        );
      } catch {}
      // Chromium caches portal identity; set it before any asynchronous initialization.
      Electron.app.setDesktopName(linux.linuxDesktopEntryName);
      if (linux.passwordStore !== null && linuxPasswordStoreCommandLine === null) {
        Electron.app.commandLine.appendSwitch("password-store", linux.passwordStore);
      }
      // Chromium keeps only the last --disable-features value, so pass the merged list.
      const disableFeatures = DesktopEarlyElectronStartup.resolveLinuxDisableFeaturesSwitch({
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
    }

    return { linux, linuxPasswordStoreCommandLine };
  });
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Complete scheme privileges and switches before later layers can observe app readiness.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effect(DesktopPreReadyElectronOptions, make),
);
