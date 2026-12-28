import { describe, expect, it } from "vite-plus/test";

import { guestLinksEncryptionConflict, guestLinksEncryptionPatch } from "./guestLinksEncryption.ts";

describe("guest links and Require encryption", () => {
  it("asks only when the other switch is on, and the chosen patch leaves the right one on", () => {
    const both = { guestSharingEnabled: true, requireEncryptedConnections: true };
    const neither = { guestSharingEnabled: false, requireEncryptedConnections: false };
    expect(guestLinksEncryptionConflict("guest-links", both)).toBe(true);
    expect(guestLinksEncryptionConflict("require-encryption", both)).toBe(true);
    expect(guestLinksEncryptionConflict("guest-links", neither)).toBe(false);
    expect(guestLinksEncryptionConflict("require-encryption", neither)).toBe(false);

    expect(guestLinksEncryptionPatch("guest-links", "turn-off-other")).toEqual({
      guestSharingEnabled: true,
      requireEncryptedConnections: false,
    });
    expect(guestLinksEncryptionPatch("require-encryption", "turn-off-other")).toEqual({
      requireEncryptedConnections: true,
      guestSharingEnabled: false,
    });
    expect(guestLinksEncryptionPatch("require-encryption", "keep-both")).toEqual({
      requireEncryptedConnections: true,
    });
  });
});
