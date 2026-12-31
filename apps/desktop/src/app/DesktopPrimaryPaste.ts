import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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
  { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" },
);
const dconfQuery = ChildProcess.make(
  "dconf",
  ["read", "/org/gnome/desktop/interface/gtk-enable-primary-paste"],
  { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" },
);

export const readGtkPrimaryPasteEnabled = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* env.XDG_CURRENT_DESKTOP?.toUpperCase().split(":").includes("GNOME")
    ? spawner.string(gsettingsQuery)
    : spawner.string(dconfQuery).pipe(Effect.catch(() => spawner.string(gsettingsQuery)));
  return output.trim() !== "false";
}).pipe(
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => true),
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  // Resolved before any window exists so the first preload never sees a provisional value.
  const enabled =
    platform === "darwin" || platform === "win32" ? true : yield* readGtkPrimaryPasteEnabled;
  return DesktopPrimaryPaste.of({ enabled });
});

export const layer = Layer.effect(DesktopPrimaryPaste, make);
