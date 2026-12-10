import type { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useServerConfigs } from "~/state/entities";

export interface AddAccountRequest {
  readonly environmentId: EnvironmentId;
  /** Opens on this provider; undefined lets the user pick one. */
  readonly driver?: ProviderDriverKind | undefined;
  readonly onCreated?: ((instanceId: ProviderInstanceId) => void) | undefined;
}

export const addAccountDialogRequestAtom = Atom.make<AddAccountRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("settings:add-account"),
);

export function openAddAccount(request: AddAccountRequest): void {
  appAtomRegistry.set(addAccountDialogRequestAtom, request);
}

export function closeAddAccount(): void {
  appAtomRegistry.set(addAccountDialogRequestAtom, null);
}

/** The server config `canAddAccount` reads: its policy and whether it keeps accounts apart. */
export function useAccountServer(environmentId: EnvironmentId | null) {
  const serverConfigs = useServerConfigs();
  return environmentId === null ? undefined : serverConfigs.get(environmentId);
}
