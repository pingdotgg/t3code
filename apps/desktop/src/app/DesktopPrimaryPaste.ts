import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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

export const readGtkPrimaryPasteEnabled = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* env.XDG_CURRENT_DESKTOP?.split(":").includes("GNOME")
    ? spawner.string(gsettingsQuery)
    : spawner.string(dconfQuery).pipe(Effect.catch(() => spawner.string(gsettingsQuery)));
  return output.trim() !== "false";
}).pipe(
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => true),
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  let enabled = true;
  if (platform !== "darwin" && platform !== "win32") {
    // Defer dconf/gsettings subprocess probing past startup and first paint so it never competes with boot.
    yield* Effect.sleep(PRIMARY_PASTE_PROBE_POST_READY_DELAY).pipe(
      Effect.andThen(readGtkPrimaryPasteEnabled),
      Effect.tap((value) =>
        Effect.sync(() => {
          enabled = value;
        }),
      ),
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
