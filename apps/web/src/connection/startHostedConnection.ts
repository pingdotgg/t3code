import "../browserPolyfills";
import "../i18n/initializeI18n";
import { isHostedStaticApp } from "../hostedPairing";
import { watchSavedTelemetry } from "../lib/deviceTelemetry";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { connectionAtomRuntime } from "./runtime";

export function startHostedConnection() {
  if (!isHostedStaticApp()) return;
  const stop = watchSavedTelemetry();
  const release = appAtomRegistry.mount(connectionAtomRuntime);
  return () => {
    release();
    stop();
  };
}
