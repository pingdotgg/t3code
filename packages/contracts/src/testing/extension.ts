/** Test-only: production code never imports this entry. */
import type { ExtensionContracts } from "@t3tools/extension-api";

import "../extension.ts";
import { installContracts, resetRegistry } from "../extensionRegistry.ts";

/** Empties the registry. For tests that install a runtime add-on in one process. */
export const resetInstalledExtensionForTest = (): void => resetRegistry();

/** Installs `contracts` as a runtime add-on with a placeholder digest. */
export const installExtensionForTest = (contracts: ExtensionContracts): void =>
  installContracts(contracts, { manifestSha256: "0".repeat(64), truhubVersion: "test" });
