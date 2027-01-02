import "../browserPolyfills";
import "../i18n/initializeI18n";
import { isHostedStaticApp } from "../hostedPairing";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { connectionAtomRuntime } from "./runtime";

export function startHostedConnection() {
  if (isHostedStaticApp()) return appAtomRegistry.mount(connectionAtomRuntime);
}
