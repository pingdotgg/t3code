import { describe, expect, it } from "vite-plus/test";

import { pairLinkPairingUrl } from "./pairLink.ts";

describe("pairLinkPairingUrl", () => {
  const pairingUrl = "https://box.example/#token=abc";
  const query = new URLSearchParams({ pairingUrl });

  it("reads the pairing URL of a pair link", () => {
    expect(pairLinkPairingUrl(`pair?${query}&autoConnect=1`)).toBe(pairingUrl);
    expect(pairLinkPairingUrl(`/pair/?${query}`)).toBe(pairingUrl);
  });

  it("rejects other paths and blank pairing URLs", () => {
    expect(pairLinkPairingUrl("pair?pairingUrl=%20")).toBeNull();
    expect(pairLinkPairingUrl(`pair/other?${query}`)).toBeNull();
    expect(pairLinkPairingUrl(`pair#${query}`)).toBeNull();
  });
});
