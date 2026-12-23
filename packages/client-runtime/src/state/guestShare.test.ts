import { describe, expect, it } from "vite-plus/test";

import { GuestShareId, type ThreadGuestShare } from "@t3tools/contracts";
import { canShareWithGuest, guestDurationMinutes, guestLinkMatchesRequest } from "./guestShare.ts";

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

describe("guest link duration and permissions", () => {
  it("converts only bounded whole units to minutes", () => {
    expect(guestDurationMinutes("1", "minutes")).toBe(1);
    expect(guestDurationMinutes("24", "hours")).toBe(1440);
    expect(guestDurationMinutes("30", "days")).toBe(43200);
    for (const raw of ["", "0", "0.25", "-1", "1e1", "31"]) {
      expect(guestDurationMinutes(raw, "days")).toBeNull();
    }
  });

  it("does not disclose a link with a different grant or lifetime", () => {
    const legacy: ThreadGuestShare = {
      id: GuestShareId.make("link"),
      createdAt: "2026-12-23T12:00:00.000Z",
      expiresAt: "2026-12-24T12:00:00.000Z",
      host: "host.example",
      guestName: null,
      messages: [],
    };
    expect(guestLinkMatchesRequest(legacy, "review", 1440)).toBe(true);
    expect(guestLinkMatchesRequest(legacy, "full-access", 1440)).toBe(false);
    expect(guestLinkMatchesRequest(legacy, "review", 60)).toBe(false);
    const full = { ...legacy, mode: "full-access" as const };
    expect(guestLinkMatchesRequest(full, "full-access", 1440)).toBe(true);
    expect(guestLinkMatchesRequest(full, "direct", 1440)).toBe(false);
    expect(guestLinkMatchesRequest(full, "full-access", 1439)).toBe(false);
  });
});
