import { describe, expect, it } from "vite-plus/test";

import {
  directWebUiRedirectUrl,
  isDirectWebUiAllowed,
  isManualPairingAllowed,
} from "./planaConfig.ts";

describe("planaConfig", () => {
  it("disables manual pairing only in Plana hosted builds with a policy API URL", () => {
    expect(isManualPairingAllowed({})).toBe(true);
    expect(isManualPairingAllowed({ policyApiUrl: null })).toBe(true);
    expect(isManualPairingAllowed({ policyApiUrl: "   " })).toBe(true);
    expect(isManualPairingAllowed({ policyApiUrl: "https://policy.planasolutions.ai" })).toBe(
      false,
    );
  });

  it("disables direct web UI serving only on provisioned sandboxes with a secure hosted app URL", () => {
    expect(isDirectWebUiAllowed({})).toBe(true);
    expect(
      isDirectWebUiAllowed({
        provisionedEnvironmentId: "env-1234567890abcdef12345678",
        hostedAppUrl: null,
      }),
    ).toBe(true);
    expect(
      isDirectWebUiAllowed({
        provisionedEnvironmentId: null,
        hostedAppUrl: "https://dashboard.planasolutions.ai",
      }),
    ).toBe(true);
    expect(
      isDirectWebUiAllowed({
        provisionedEnvironmentId: "env-1234567890abcdef12345678",
        hostedAppUrl: "http://insecure.example.com",
      }),
    ).toBe(true);
    expect(
      isDirectWebUiAllowed({
        provisionedEnvironmentId: "env-1234567890abcdef12345678",
        hostedAppUrl: "https://dashboard.planasolutions.ai/",
      }),
    ).toBe(false);
    expect(
      directWebUiRedirectUrl({
        hostedAppUrl: "https://dashboard.planasolutions.ai/",
      }),
    ).toBe("https://dashboard.planasolutions.ai");
  });
});
