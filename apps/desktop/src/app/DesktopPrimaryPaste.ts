import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";

const PRIMARY_PASTE_PROBE_POST_READY_DELAY = Duration.millis(1_500);

export class DesktopPrimaryPaste extends Context.Service<
  DesktopPrimaryPaste,
  {
    readonly enabled: boolean;
  }
>()("@t3tools/desktop/app/DesktopPrimaryPaste") {}

// Chrome applies gtk-enable-primary-paste from chrome/, which Electron does not include.
// GNOME applies the key's schema default (false since gsettings-desktop-schemas 50); elsewhere
// only a value the user set is a choice. `dconf read` prints nothing for an unset key, but it is
// an optional package (dconf-cli), so without it fall back to the effective value.
const gsettingsQuery = ChildProcess.make(
  "gsettings",
  ["get", "org.gnome.desktop.interface", "gtk-enable-primary-paste"],
  { stdin: "ignore", stderr: "ignore" },
);
const dconfQuery = ChildProcess.make(
  "dconf",
  ["read", "/org/gnome/desktop/interface/gtk-enable-primary-paste"],
  { stdin: "ignore", stderr: "ignore" },
);

function parseGtkSettingsIniPrimaryPaste(content: string): boolean | null {
  let inSettingsSection = false;
  let value: boolean | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inSettingsSection = line.slice(1, -1).trim().toLowerCase() === "settings";
      continue;
    }
    if (!inSettingsSection) continue;
    const match = /^gtk-enable-primary-paste\s*=\s*([^\s#;]+)/i.exec(line);
    if (!match) continue;
    const normalized = match[1]!.toLowerCase();
    if (normalized === "false" || normalized === "0") {
      value = false;
    } else if (normalized === "true" || normalized === "1") {
      value = true;
    }
  }
  return value;
}

const readGtkSettingsIniPrimaryPaste = Effect.gen(function* () {
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const homeDirectory = yield* Effect.serviceOption(HostProcess.HomeDirectory);
  const env = yield* Effect.serviceOption(HostProcess.Environment);
  if (Option.isNone(fileSystem) || Option.isNone(path) || Option.isNone(homeDirectory)) {
    return null;
  }
  const xdgConfigHome = Option.isSome(env) ? env.value.XDG_CONFIG_HOME?.trim() : undefined;
  const configRoot =
    xdgConfigHome && xdgConfigHome.length > 0
      ? xdgConfigHome
      : path.value.join(homeDirectory.value, ".config");
  const candidates = [
    path.value.join(configRoot, "gtk-4.0", "settings.ini"),
    path.value.join(configRoot, "gtk-3.0", "settings.ini"),
  ];
  for (const filePath of candidates) {
    const content = yield* fileSystem.value
      .readFileString(filePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (content === null) continue;
    const parsed = parseGtkSettingsIniPrimaryPaste(content);
    if (parsed !== null) return parsed;
  }
  return null;
});

const readGtkPrimaryPasteSetting = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* env.XDG_CURRENT_DESKTOP?.split(":").includes("GNOME")
    ? spawner.string(gsettingsQuery)
    : spawner.string(dconfQuery).pipe(Effect.catch(() => spawner.string(gsettingsQuery)));
  const trimmed = output.trim();
  if (trimmed === "false") return false;
  if (trimmed === "true") return true;
  return null;
}).pipe(
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => null),
);

export const readGtkPrimaryPasteEnabled = readGtkPrimaryPasteSetting.pipe(
  Effect.map((setting) => setting !== false),
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const electronWindow = yield* Effect.serviceOption(ElectronWindow.ElectronWindow);
  const iniSetting =
    platform !== "darwin" && platform !== "win32" ? yield* readGtkSettingsIniPrimaryPaste : null;
  let enabled = iniSetting ?? true;
  if (platform !== "darwin" && platform !== "win32") {
    // Defer dconf/gsettings subprocess probing past startup and first paint so it never competes
    // with boot, then push any change to already-open windows.
    yield* Effect.sleep(PRIMARY_PASTE_PROBE_POST_READY_DELAY).pipe(
      Effect.andThen(readGtkPrimaryPasteSetting),
      Effect.flatMap((probed) => {
        const nextEnabled = probed ?? iniSetting ?? true;
        if (nextEnabled === enabled) return Effect.void;
        enabled = nextEnabled;
        if (Option.isNone(electronWindow)) return Effect.void;
        return electronWindow.value
          .sendAll(IpcChannels.PRIMARY_PASTE_CHANGED_CHANNEL, enabled)
          .pipe(Effect.ignore);
      }),
      Effect.forkScoped,
    );
  }
  return DesktopPrimaryPaste.of({
    get enabled() {
      return enabled;
    },
  });
});

export const layer = Layer.effect(DesktopPrimaryPaste, make);
