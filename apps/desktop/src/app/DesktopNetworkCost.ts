import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class DesktopNetworkCost extends Context.Service<
  DesktopNetworkCost,
  {
    /** False when the OS cannot say, so background work runs as it did before. */
    readonly isMetered: Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/app/DesktopNetworkCost") {}

const commandOptions = { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" } as const;

// WinRT types load only in Windows PowerShell 5.1, not pwsh. Prints Unrestricted, Fixed, Variable
// or Unknown, or nothing when no profile has internet access.
const windowsCostQuery = ChildProcess.make(
  "powershell.exe",
  [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "$null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]; " +
      "$p = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile(); " +
      "if ($p) { $p.GetConnectionCost().NetworkCostType }",
  ],
  commandOptions,
);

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

export const readIsMetered = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if (platform === "win32") {
    const cost = (yield* spawner.string(windowsCostQuery)).trim();
    return cost === "Fixed" || cost === "Variable";
  }
  if (platform === "linux") {
    const metered = (yield* spawner.string(networkManagerMeteredQuery)).trim();
    return metered === "u 1" || metered === "u 3";
  }
  return false;
}).pipe(
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed(() => false),
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return DesktopNetworkCost.of({
    isMetered: readIsMetered.pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.withSpan("DesktopNetworkCost.isMetered"),
    ),
  });
});

export const layer = Layer.effect(DesktopNetworkCost, make);
