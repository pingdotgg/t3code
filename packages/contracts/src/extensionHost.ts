/**
 * Changes the extension registry. Only the extension hosts import this: the server's
 * ServerExtensionHost, after it registered a verified add-on, and the web's add-on loader, after
 * it verified the add-on's web module. Everything else reads the registry through the package index.
 */
import type { ExtensionContracts } from "@t3tools/extension-api";

import "./extension.ts";
import { installContracts, registry, type InstalledAddon } from "./extensionRegistry.ts";

/**
 * Installs a runtime add-on's `contracts` as this process's extension. Throws when they are invalid
 * or another extension is already installed; installing the same contracts again does nothing.
 */
export const installAddonExtension = (contracts: ExtensionContracts, addon: InstalledAddon): void =>
  installContracts(contracts, addon);

/** Marks the installed extension usable or not; see `isExtensionAvailable`. */
export const setExtensionAvailable = (available: boolean): void => {
  registry.available = available;
};

/**
 * Sets what else must hold, read at every call, for a runtime add-on to count as available: the
 * add-on loader's live authorization and confirmed registration. A host that never got to clear
 * its flag (a switch off that hangs before it) then still advertises nothing. Null removes it.
 */
export const setExtensionAvailabilityGate = (gate: (() => boolean) | null): void => {
  registry.gate = gate;
};
