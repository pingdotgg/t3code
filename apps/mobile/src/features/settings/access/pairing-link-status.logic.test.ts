import { describe, expect, it } from "vite-plus/test";

import { shouldShowPairingLinkStatusWarning } from "./pairing-link-status.logic";

describe("pairing link status warning", () => {
  it.each([
    { connected: false, canRead: true, hasError: false, expected: true },
    { connected: true, canRead: false, hasError: false, expected: true },
    { connected: true, canRead: true, hasError: true, expected: true },
    { connected: true, canRead: true, hasError: false, expected: false },
  ])("returns $expected for $connected, $canRead, $hasError", (input) => {
    expect(shouldShowPairingLinkStatusWarning(input.connected, input.canRead, input.hasError)).toBe(
      input.expected,
    );
  });
});
