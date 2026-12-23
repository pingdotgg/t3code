import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class DesktopClockFormat extends Context.Service<
  DesktopClockFormat,
  {
    readonly hourCycle: "h12" | "h23" | undefined;
  }
>()("@t3tools/desktop/app/DesktopClockFormat") {}

// GNOME keeps the 12h/24h choice apart from LC_TIME. Its schema default ('24h') is what GNOME's
// own clock shows, so it is only read inside a GNOME session.
const clockFormatQuery = ChildProcess.make(
  "gsettings",
  ["get", "org.gnome.desktop.interface", "clock-format"],
  { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" },
);

export const readGnomeHourCycle = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  if (!env.XDG_CURRENT_DESKTOP?.toUpperCase().split(":").includes("GNOME")) return undefined;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = (yield* spawner.string(clockFormatQuery)).trim();
  return output === "'24h'" ? "h23" : output === "'12h'" ? "h12" : undefined;
}).pipe(
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => undefined),
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  // Resolved before any window exists because the renderer reads the locale synchronously.
  const hourCycle = platform === "linux" ? yield* readGnomeHourCycle : undefined;
  return DesktopClockFormat.of({ hourCycle });
});

export const layer = Layer.effect(DesktopClockFormat, make);
