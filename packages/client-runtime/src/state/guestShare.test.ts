import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuest, guestSharePermissions } from "./guestShare.ts";

it("limits guest permissions to the server capabilities and the creator’s scopes", () => {
  const full = { supportsFull: true, canReadFiles: true };
  expect(guestSharePermissions(false, true, full)).toEqual(["approval"]);
  expect(guestSharePermissions(true, false, full)).toEqual(["view", "approval"]);
  expect(guestSharePermissions(true, true, { ...full, canReadFiles: false })).toEqual([
    "view",
    "approval",
    "trusted",
  ]);
  expect(guestSharePermissions(true, true, full)).toEqual(["view", "approval", "trusted", "full"]);
  expect(guestSharePermissions(undefined, true)).toEqual(["approval"]);
  expect(guestSharePermissions(true, false)).toEqual(["view", "approval"]);
  expect(guestSharePermissions(true, true)).toEqual(["view", "approval", "trusted"]);
});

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
