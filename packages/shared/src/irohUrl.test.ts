import { describe, expect, it } from "vite-plus/test";

import { formatIrohUrl, irohLocalHost, isIrohLocalHost, parseIrohUrl } from "./irohUrl.ts";

const endpointId = "ab".repeat(32);

describe("iroh URLs", () => {
  it("round-trips an address, with and without a relay hint", () => {
    const relayed = { endpointId, relayUrl: "https://relay.example.com/" };
    expect(parseIrohUrl(formatIrohUrl(relayed))).toEqual(relayed);
    expect(parseIrohUrl(formatIrohUrl({ endpointId }))).toEqual({ endpointId });
  });

  it("reads a pairing link and keeps the token out of the address", () => {
    expect(
      parseIrohUrl(
        `iroh://${endpointId.toUpperCase()}/pair?relay=https%3A%2F%2Fr.example%2F#token=abc?relay=https://evil.example/`,
      ),
    ).toEqual({ endpointId, relayUrl: "https://r.example/" });
  });

  it.each([
    `http://${endpointId}/`,
    "iroh://abcd/",
    `iroh://${endpointId}ff/`,
    `iroh://${endpointId}.example.com/`,
    "",
  ])("rejects %s", (value) => {
    expect(parseIrohUrl(value)).toBeNull();
  });

  it("recognizes only its own local names", () => {
    expect(isIrohLocalHost(new URL(`http://${irohLocalHost(endpointId, 4100)}/`).hostname)).toBe(
      true,
    );
    for (const other of [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      `x${"ab".repeat(8)}.localhost`,
    ]) {
      expect(isIrohLocalHost(other)).toBe(false);
    }
  });

  it.each(["http://r.example/", "https://user:pass@r.example/", "https://r.example/path"])(
    "drops the relay %s",
    (relay) => {
      expect(parseIrohUrl(`iroh://${endpointId}/?relay=${relay}`)).toEqual({ endpointId });
    },
  );
});
