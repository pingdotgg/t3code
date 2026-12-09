// @effect-diagnostics nodeBuiltinImport:off - pre-ready Electron setup reads settings, prepares the Linux desktop entry, and asks Hyprland for its version synchronously before app services are available.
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
import { trimmedString } from "./DesktopConfig.ts";
import { resolveDesktopAppBranding } from "./DesktopEnvironment.ts";
import {
  appImageUrlHandlerPath,
  renderAppImageUrlHandler,
  renderUrlHandlerDesktopEntry,
  replacedVersionedAppImagePath,
} from "./DesktopLinuxUrlHandler.ts";
import { applyDefaultLinuxMallocEnv } from "./linuxMallocEnv.ts";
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

const resolveEarlyLinuxElectronOptionsFromProcess = (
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
    readonly syncLinuxDesktopEntry?: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopPreReadyPlatform/DesktopPreReadyElectronOptions") {}

const LinuxDesktopEntryConfig = Config.all({
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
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
    if (platform === "linux") {
      applyDefaultLinuxMallocEnv(process.env);
    }

    const enableFeaturesSwitch = readCommandLineSwitchValue(
      Electron.app.commandLine,
      "enable-features",
    );
    const existingDisableFeaturesSwitch = readCommandLineSwitchValue(
      Electron.app.commandLine,
      "disable-features",
    );
    let effectiveDisableFeaturesSwitch = existingDisableFeaturesSwitch;

    const linuxPasswordStoreCommandLine =
      platform === "linux"
        ? readCommandLineSwitchValue(Electron.app.commandLine, "password-store")
        : null;
    const linux =
      platform === "linux" ? resolveEarlyLinuxElectronOptionsFromProcess(homeDirectory) : null;

    let syncLinuxDesktopEntry: Effect.Effect<void> = Effect.void;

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
      // Chromium caches portal identity; keep setDesktopName pre-ready and defer .desktop/icon
      // file sync writes past app ready so pre-ready startup avoids synchronous disk writes.
      Electron.app.setDesktopName(linux.linuxDesktopEntryName);
      syncLinuxDesktopEntry = Effect.sync(() => {
        // The portal also requires a valid desktop entry. An AppImage update may
        // have removed the executable referenced by the previous launch's entry.
        try {
          const applicationsDir = NodePath.posix.join(
            Option.getOrElse(linuxDesktopEntryConfig.xdgDataHome, () =>
              NodePath.posix.join(homeDirectory, ".local", "share"),
            ),
            "applications",
          );
          const iconPath = Electron.app.isPackaged
            ? NodePath.posix.join(
                applicationsDir,
                "..",
                "icons",
                `${linux.linuxDesktopEntryName}.png`,
              )
            : undefined;
          const desktopEntryPath = NodePath.posix.join(
            applicationsDir,
            linux.linuxDesktopEntryName,
          );
          let previousEntry: string | undefined;
          try {
            previousEntry = NodeFS.readFileSync(desktopEntryPath, "utf8");
          } catch {}
          const relaunchedByUpdater = Option.contains(
            linuxDesktopEntryConfig.relaunchedByUpdater,
            "true",
          );
          const { appImagePath } = linuxDesktopEntryConfig;
          if (
            previousEntry !== undefined &&
            Option.isSome(appImagePath) &&
            Option.isNone(linuxDesktopEntryConfig.launcherPath) &&
            relaunchedByUpdater
          ) {
            try {
              const replacedPath = replacedVersionedAppImagePath({
                previousEntry,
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
                }),
                { encoding: "utf8", mode: 0o755 },
              );
            }
            execTarget = handlerPath;
          }
          const renderedDesktopEntry = renderUrlHandlerDesktopEntry({
            displayName: resolveDesktopAppBranding({
              isDevelopment: linux.isDevelopment,
              appVersion: Electron.app.getVersion(),
            }).displayName,
            execTarget,
            scheme: ElectronProtocol.getDesktopScheme(linux.isDevelopment),
            ...(iconPath === undefined ? {} : { iconPath }),
          });
          const desktopEntryChanged = previousEntry !== renderedDesktopEntry;
          if (
            iconPath !== undefined &&
            (relaunchedByUpdater || desktopEntryChanged || !NodeFS.existsSync(iconPath))
          ) {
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
          if (desktopEntryChanged) {
            NodeFS.mkdirSync(applicationsDir, { recursive: true });
            NodeFS.writeFileSync(desktopEntryPath, renderedDesktopEntry, "utf8");
          }
        } catch {}
      });
      if (linux.passwordStore !== null && linuxPasswordStoreCommandLine === null) {
        Electron.app.commandLine.appendSwitch("password-store", linux.passwordStore);
      }
      // Chromium keeps only the last --disable-features value, so pass the merged list.
      const linuxDisableFeatures = DesktopEarlyElectronStartup.resolveLinuxDisableFeaturesSwitch({
        env: process.env,
        ozonePlatform: readCommandLineSwitchValue(Electron.app.commandLine, "ozone-platform"),
        enableFeatures: enableFeaturesSwitch,
        disableFeatures: effectiveDisableFeaturesSwitch,
        readHyprctlVersionJson: () =>
          NodeChildProcess.execFileSync("hyprctl", ["version", "-j"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 1000,
            maxBuffer: 64 * 1024,
          }),
      });
      if (linuxDisableFeatures !== null) {
        effectiveDisableFeaturesSwitch = linuxDisableFeatures;
      }
    }

    if (
      effectiveDisableFeaturesSwitch !== null &&
      effectiveDisableFeaturesSwitch !== existingDisableFeaturesSwitch
    ) {
      Electron.app.commandLine.appendSwitch("disable-features", effectiveDisableFeaturesSwitch);
    }

    return { linux, linuxPasswordStoreCommandLine, syncLinuxDesktopEntry };
  });
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Complete scheme privileges and switches before later layers can observe app readiness.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effect(DesktopPreReadyElectronOptions, make),
);
