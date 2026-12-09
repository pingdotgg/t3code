import { describe, expect, it } from "vite-plus/test";

import {
  resolveHostedEmptyMode,
  type HostedEmptyMode,
  type HostedEmptyModeInput,
} from "./hostedEmptyMode.logic";

describe("resolveHostedEmptyMode", () => {
  const cases: ReadonlyArray<readonly [HostedEmptyModeInput, HostedEmptyMode]> = [
    [{ localEnvironmentOff: true, cloudEnabled: false, manualPairingAllowed: false }, "local-off"],
    [{ localEnvironmentOff: true, cloudEnabled: true, manualPairingAllowed: false }, "local-off"],
    [{ localEnvironmentOff: true, cloudEnabled: false, manualPairingAllowed: true }, "local-off"],
    [{ localEnvironmentOff: true, cloudEnabled: true, manualPairingAllowed: true }, "local-off"],
    [
      { localEnvironmentOff: false, cloudEnabled: false, manualPairingAllowed: false },
      "plana-unconfigured",
    ],
    [
      { localEnvironmentOff: false, cloudEnabled: true, manualPairingAllowed: false },
      "plana-hosted",
    ],
    [
      { localEnvironmentOff: false, cloudEnabled: false, manualPairingAllowed: true },
      "manual-pairing",
    ],
    [{ localEnvironmentOff: false, cloudEnabled: true, manualPairingAllowed: true }, "t3-connect"],
  ];

  it.each(cases)("maps %o -> %s", (input, expected) => {
    expect(resolveHostedEmptyMode(input)).toBe(expected);
  });
});
