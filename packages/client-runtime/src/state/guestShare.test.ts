import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuest, resolveGuestSharingControl } from "./guestShare.ts";

describe("canShareWithGuest", () => {
  it("requires permission and the beta, and respects the environment's Connect policy", () => {
    const enabled = { settings: { guestSharingEnabled: true } };
    expect(canShareWithGuest(true, enabled)).toBe(true);
    expect(canShareWithGuest(false, enabled)).toBe(false);
    expect(canShareWithGuest(true, undefined)).toBe(false);
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: false } })).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...enabled,
        managedPolicy: {
          organization: "Example",
          lockedSettings: [],
          limits: { connect: false },
        },
      }),
    ).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...enabled,
        managedPolicy: { organization: "Example", lockedSettings: [] },
      }),
    ).toBe(true);
  });
});

describe("resolveGuestSharingControl", () => {
  it("keeps sharing possible to turn off, but not on, without T3 Connect", () => {
    const signedOut = { signedOut: true, connectDenied: false };
    expect(
      resolveGuestSharingControl({ ...signedOut, enabledByEnvironment: [false, true] }),
    ).toEqual({ anyEnabled: true, canTurnOn: false, offerSignIn: false });
    expect(
      resolveGuestSharingControl({ ...signedOut, enabledByEnvironment: [false, false] }),
    ).toEqual({ anyEnabled: false, canTurnOn: false, offerSignIn: true });
    expect(
      resolveGuestSharingControl({
        signedOut: false,
        connectDenied: true,
        enabledByEnvironment: [false, true],
      }),
    ).toEqual({ anyEnabled: true, canTurnOn: false, offerSignIn: false });
  });
});
