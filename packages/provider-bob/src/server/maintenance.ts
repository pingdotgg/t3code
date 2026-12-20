import { makePackageManagedProviderMaintenanceResolver } from "@t3tools/provider-core/server/maintenanceResolver";

import { BOB_DRIVER_KIND } from "./constants.ts";

/**
 * Bob Shell ships as the `@ibm/bob` npm package and has no update subcommand,
 * so only the package manager that owns the install can update it.
 */
export const BobMaintenanceResolver = makePackageManagedProviderMaintenanceResolver({
  provider: BOB_DRIVER_KIND,
  npmPackageName: "@ibm/bob",
  nativeUpdate: null,
});
