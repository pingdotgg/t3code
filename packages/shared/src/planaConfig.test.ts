import { describe, expect, it } from "vite-plus/test";

import {
  PLANA_PRODUCT_CONFIG,
  directWebUiRedirectUrl,
  isDirectWebUiAllowed,
  isManualPairingAllowed,
} from "./planaConfig.ts";

describe("planaConfig", () => {
  it("disables manual pairing by default and honors explicit test overrides", () => {
    expect(PLANA_PRODUCT_CONFIG.manualPairing).toBe(false);
    expect(isManualPairingAllowed()).toBe(false);
    expect(isManualPairingAllowed(true)).toBe(true);
    expect(isManualPairingAllowed(false)).toBe(false);
  });

  it("disables direct web UI serving on provisioned sandboxes by default", () => {
    expect(PLANA_PRODUCT_CONFIG.directWebUiOnProvisionedSandbox).toBe(false);
    expect(isDirectWebUiAllowed({})).toBe(true);
    expect(isDirectWebUiAllowed({ provisionedEnvironmentId: null })).toBe(true);
    expect(isDirectWebUiAllowed({ provisionedEnvironmentId: "   " })).toBe(true);
    expect(
      isDirectWebUiAllowed({
        provisionedEnvironmentId: "env-1234567890abcdef12345678",
      }),
    ).toBe(false);
    expect(
      directWebUiRedirectUrl({
        hostedAppUrl: "https://dashboard.planasolutions.ai/",
      }),
    ).toBe("https://dashboard.planasolutions.ai");
    expect(
      directWebUiRedirectUrl({
        hostedAppUrl: "http://insecure.example.com",
      }),
    ).toBe(null);
  });
});
