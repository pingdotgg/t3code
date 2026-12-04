import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  GuestRedeemRequest,
  GuestShareCreateInput,
  joinedGuestCount,
  ThreadGuestShare,
} from "./guestShare.ts";

const isRedeem = Schema.is(GuestRedeemRequest);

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

describe("ThreadGuestShare", () => {
  it("decodes a share stored before links had options, and counts its one guest", () => {
    const decode = Schema.decodeUnknownSync(ThreadGuestShare);
    const share = decode({
      id: "share",
      host: "env.t3.test",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-02T00:00:00.000Z",
      guestName: "Sam",
      messages: [
        { id: "message", text: "Hi", status: "pending", submittedAt: "2026-01-01T00:00:00.000Z" },
      ],
    });
    expect(share.maxGuests).toBeUndefined();
    expect(share.autoSend).toBeUndefined();
    expect(share.tokenBudget).toBeUndefined();
    expect(share.messages[0]?.guestId).toBeUndefined();
    expect(joinedGuestCount(share)).toBe(1);
    expect(joinedGuestCount({ ...share, guestName: null })).toBe(0);
  });

  it("refuses more guests than a link can hold", () => {
    const isCreate = Schema.is(GuestShareCreateInput);
    expect(isCreate({ threadId: "thread" })).toBe(true);
    expect(isCreate({ threadId: "thread", maxGuests: 10, autoSend: true, tokenBudget: 1 })).toBe(
      true,
    );
    expect(isCreate({ threadId: "thread", maxGuests: 11 })).toBe(false);
    expect(isCreate({ threadId: "thread", tokenBudget: 0 })).toBe(false);
  });
});
