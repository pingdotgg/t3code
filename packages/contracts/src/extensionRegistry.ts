import {
  extensionContractProblems,
  type ExtensionAccess,
  type ExtensionContracts,
} from "@t3tools/extension-api";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "./auth.ts";

/**
 * The registry's state. Only `extension.ts` (readers), `extensionHost.ts` (the host's install
 * code) and `testing/extension.ts` import this module; no package entry exports it, and tests
 * reach `testing/extension.ts` by path, so no app bundle can.
 */

/** Where a runtime add-on's files came from: its signed manifest's digest and app version. */
export interface InstalledAddon {
  readonly manifestSha256: string;
  readonly truhubVersion: string;
}

interface RegistryState {
  installed: ExtensionContracts | null;
  installedAtBuild: boolean;
  addon: InstalledAddon | null;
  /** False once the person lost access: entry points refuse and clients hide the extension. */
  available: boolean;
  /**
   * A runtime add-on's own say, read at every call: whether its authorization holds now and its
   * registration was confirmed. Null for a build-time extension, which has none.
   */
  gate: (() => boolean) | null;
}

export const registry: RegistryState = {
  installed: null,
  installedAtBuild: false,
  addon: null,
  available: true,
  gate: null,
};

/** The scope each extension RPC needs, by tag; filled when an extension is installed. */
const rpcScopes = new Map<string, AuthEnvironmentScope>();

/** The scope extension RPC `method` needs, or undefined when it is not one. */
export const extensionRpcScope = (method: string): AuthEnvironmentScope | undefined =>
  rpcScopes.get(method);

const scopeFor = (access: ExtensionAccess): AuthEnvironmentScope =>
  access === "write" ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope;

export const installContracts = (
  contracts: ExtensionContracts,
  addon: InstalledAddon | null,
): void => {
  if (registry.installed === contracts) return;
  if (registry.installed !== null) {
    throw new Error(`The ${registry.installed.id} extension is already installed.`);
  }
  const problems = extensionContractProblems(contracts);
  if (problems.length > 0) {
    throw new Error(`The extension is invalid: ${problems.join("; ")}.`);
  }
  for (const [tag, access] of Object.entries(contracts.access as Record<string, ExtensionAccess>)) {
    rpcScopes.set(tag, scopeFor(access));
  }
  registry.installed = contracts;
  registry.addon = addon;
  registry.available = true;
};

export const resetRegistry = (): void => {
  if (registry.installedAtBuild) throw new Error("A build-time extension cannot be uninstalled.");
  registry.installed = null;
  registry.addon = null;
  registry.available = true;
  registry.gate = null;
  rpcScopes.clear();
};
