import { expect, it } from "@effect/vitest";

import { BUILT_IN_DRIVERS } from "./provider/builtInDrivers.ts";
import { providerSettingsSecretFields } from "./settingsSecrets.ts";

it("registers secret settings fields of every built-in driver", () => {
  for (const driver of BUILT_IN_DRIVERS) {
    expect(providerSettingsSecretFields(driver.driverKind), driver.driverKind).toBeDefined();
  }
});
