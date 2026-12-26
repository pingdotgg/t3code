import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class DesktopNetworkCost extends Context.Service<
  DesktopNetworkCost,
  {
    /** False when the OS cannot say, so background work runs as it did before. */
    readonly isMetered: () => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/app/DesktopNetworkCost") {}

const commandOptions = { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" } as const;

// WinRT types load only in Windows PowerShell 5.1, not pwsh. Prints e.g. "Unrestricted False False"
// (cost type, roaming, over data limit), or nothing when no profile has internet access.
const windowsCostScript =
  "$null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]; " +
  "$p = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile(); " +
  "if ($p) { $c = $p.GetConnectionCost(); '{0} {1} {2}' -f $c.NetworkCostType, $c.Roaming, $c.OverDataLimit }";

// NMMetered: 1 is yes and 3 is guess-yes; 0, 2 and 4 are unknown, no and guess-no.
const networkManagerMeteredQuery = ChildProcess.make(
  "busctl",
  [
    "get-property",
    "org.freedesktop.NetworkManager",
    "/org/freedesktop/NetworkManager",
    "org.freedesktop.NetworkManager",
    "Metered",
  ],
  commandOptions,
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const windowsCostQuery = ChildProcess.make(
    windowsPowerShellPath(env),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCostScript],
    commandOptions,
  );

  const isMetered = Effect.fn("DesktopNetworkCost.isMetered")(
    function* () {
      if (platform === "win32") {
        const [costType, roaming, overDataLimit] = (yield* spawner.string(windowsCostQuery))
          .trim()
          .split(" ");
        return (
          costType === "Fixed" ||
          costType === "Variable" ||
          roaming === "True" ||
          overDataLimit === "True"
        );
      }
      if (platform === "linux") {
        const metered = (yield* spawner.string(networkManagerMeteredQuery)).trim();
        return metered === "u 1" || metered === "u 3";
      }
      return false;
    },
    // Windows PowerShell often needs several seconds to cold-start.
    Effect.timeout("15 seconds"),
    Effect.orElseSucceed(() => false),
  );

  return DesktopNetworkCost.of({ isMetered });
});

export const layer = Layer.effect(DesktopNetworkCost, make);
