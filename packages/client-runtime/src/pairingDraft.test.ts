import { describe, expect, it } from "vite-plus/test";

import { pairingDraftIsCurrent, type PairingDraft } from "./pairingDraft.ts";

describe("pairing draft ownership", () => {
  it("keeps a newer draft when an earlier pairing finishes", () => {
    const submitted: PairingDraft = { host: "one", code: "first", target: null };
    const newer: PairingDraft = { host: "two", code: "second", target: null };

    expect(pairingDraftIsCurrent(submitted, submitted)).toBe(true);
    expect(pairingDraftIsCurrent(newer, submitted)).toBe(false);
    expect(pairingDraftIsCurrent(null, submitted)).toBe(false);
  });
});
