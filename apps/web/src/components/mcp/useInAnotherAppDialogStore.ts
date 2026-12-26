import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export const mcpAppDialogRequestAtom = Atom.make<{
  readonly environmentId: EnvironmentId | null;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("mcp:use-in-another-app"));

/** Opens the wizard for `environmentId`, or for the one Sharing & access picks when null. */
export function openUseInAnotherApp(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(mcpAppDialogRequestAtom, { environmentId });
}

export function closeUseInAnotherApp(): void {
  appAtomRegistry.set(mcpAppDialogRequestAtom, null);
}
