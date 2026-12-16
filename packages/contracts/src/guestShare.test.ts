import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  formatGuestAttributedMessage,
  guestSharePermission,
  GuestRedeemRequest,
  ThreadGuestShare,
  isGuestShareExpired,
} from "./guestShare.ts";

const isRedeem = Schema.is(GuestRedeemRequest);
const shareJson = Schema.toCodecJson(ThreadGuestShare);
const decodeShareJson = Schema.decodeSync(shareJson);
const encodeShareJson = Schema.encodeSync(shareJson);
const decodeShare = Schema.decodeUnknownSync(ThreadGuestShare);

describe("GuestRedeemRequest", () => {
  it("accepts a one-line name and rejects names that break the attribution line", () => {
    expect(isRedeem({ credential: "invite", name: "Maya Chen" })).toBe(true);
    for (const name of [
      "Maya\nowner",
      "Maya owner",
      "Maya owner",
      "Maya\u0007",
      "Theo\u202E (owner)",
      "Theo\u2066x",
    ]) {
      expect(isRedeem({ credential: "invite", name })).toBe(false);
    }
  });
});

it("keeps legacy shares approval-only and preserves their expiry across JSON round trips", () => {
  const legacy = {
    id: "old",
    host: "env.t3.test",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-02T00:00:00.000Z",
    guestName: "Sam",
    messages: [],
  };
  const share = decodeShareJson(legacy);
  expect(guestSharePermission(share)).toBe("approval");
  expect(isGuestShareExpired(share, Date.parse(legacy.expiresAt))).toBe(true);
  expect(encodeShareJson(share)).toEqual(legacy);
  const full = { ...share, permission: "full" as const, expiresAt: null };
  const encodedFull = encodeShareJson(full) as Record<string, unknown>;
  expect(typeof encodedFull.expiresAt).toBe("string");
  expect(encodedFull.noExpiry).toBe(true);
  expect(decodeShare(encodedFull)).toEqual(full);
  expect(decodeShare({ ...legacy, expiresAt: null })).toEqual({ ...share, expiresAt: null });
  expect(isGuestShareExpired(full, Date.parse(legacy.expiresAt))).toBe(false);
});

it("attributes approved and trusted messages to the guest", () => {
  expect(formatGuestAttributedMessage("approval", "Sam", "Hello")).toBe(
    "Message from guest Sam, sent by the owner:\n\nHello",
  );
  expect(formatGuestAttributedMessage("trusted", "Sam", "Hello")).toBe(
    "Message from guest Sam:\n\nHello",
  );
});
