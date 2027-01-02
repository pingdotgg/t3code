import "@t3tools/shared/browserPolyfills";
import "../i18n/initializeI18n";
import { isHostedStaticApp } from "../hostedPairing";
import { startTelemetry } from "../lib/telemetryFleet";
import { appAtomRegistry } from "../rpc/atomRegistry";

export function startHostedConnection(main: Promise<unknown>) {
  if (!isHostedStaticApp()) return;
  // Watching the fleet starts the connection runtime and applies consent as each host reports.
  const release = startTelemetry();
  // Main takes over during module evaluation. If it never loads, even idle session atoms
  // would keep the sockets open on the static error page.
  void main.then(release, () => appAtomRegistry.dispose());
}
