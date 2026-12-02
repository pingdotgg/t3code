import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import { appAtomRegistry } from "../../state/atom-registry";

export function deactivateCloudRelayAccount(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export const cloudAccountService = {
  attach: () => () => undefined,
};
