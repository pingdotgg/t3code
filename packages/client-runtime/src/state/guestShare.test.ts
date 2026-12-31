import { describe, expect, it } from "vite-plus/test";

import {
  canShareWithGuest,
  nextGuestSharingEnabledValue,
  resolveGuestSharingControlState,
} from "./guestShare.ts";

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

describe("resolveGuestSharingControlState", () => {
  it("offers sign-in only when signed out, all targets are off, and no org policy blocks it", () => {
    expect(
      resolveGuestSharingControlState({
        signedOut: true,
        currentEnabled: false,
        targetEnabledValues: [false],
        connectDenied: false,
        managedPolicies: [undefined],
      }),
    ).toEqual({ anyEnabled: false, canTurnOn: false, showSignIn: true });

    // Single enabled environment while signed out keeps the switch so the user can turn it off.
    expect(
      resolveGuestSharingControlState({
        signedOut: true,
        currentEnabled: true,
        targetEnabledValues: [true],
        connectDenied: false,
        managedPolicies: [undefined],
      }),
    ).toEqual({ anyEnabled: true, canTurnOn: false, showSignIn: false });

    // Mixed multi-environment scope (primary off, secondary on) keeps the switch while signed out.
    expect(
      resolveGuestSharingControlState({
        signedOut: true,
        currentEnabled: false,
        targetEnabledValues: [false, true],
        connectDenied: false,
        managedPolicies: [undefined, undefined],
      }),
    ).toEqual({ anyEnabled: true, canTurnOn: false, showSignIn: false });

    // Org policies blocking Connect or locking guestSharingEnabled show the managed lock instead of Sign in.
    expect(
      resolveGuestSharingControlState({
        signedOut: true,
        currentEnabled: false,
        targetEnabledValues: [false],
        connectDenied: true,
        managedPolicies: [
          { organization: "Example", lockedSettings: [], limits: { connect: false } },
        ],
      }),
    ).toEqual({ anyEnabled: false, canTurnOn: false, showSignIn: false });

    expect(
      resolveGuestSharingControlState({
        signedOut: true,
        currentEnabled: false,
        targetEnabledValues: [false],
        connectDenied: false,
        managedPolicies: [{ organization: "Example", lockedSettings: ["guestSharingEnabled"] }],
      }),
    ).toEqual({ anyEnabled: false, canTurnOn: false, showSignIn: false });

    // Signed in with no Connect denial allows turning guest sharing on and off.
    expect(
      resolveGuestSharingControlState({
        signedOut: false,
        currentEnabled: false,
        targetEnabledValues: [false, true],
        connectDenied: false,
        managedPolicies: [undefined, undefined],
      }),
    ).toEqual({ anyEnabled: true, canTurnOn: true, showSignIn: false });
  });
});

describe("nextGuestSharingEnabledValue", () => {
  it("forces false when turning guest sharing on is disallowed", () => {
    expect(nextGuestSharingEnabledValue(true, true)).toBe(true);
    expect(nextGuestSharingEnabledValue(false, true)).toBe(false);
    expect(nextGuestSharingEnabledValue(true, false)).toBe(false);
    expect(nextGuestSharingEnabledValue(false, false)).toBe(false);
  });
});
