import { describe, expect, it } from "vite-plus/test";

import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";

describe("buildPairingUrl", () => {
  it("uses HTTP for a schemeless IP address", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "pairing-token")).toBe(
      "http://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it("keeps HTTPS as the default for a schemeless hostname", () => {
    expect(buildPairingUrl("remote.example.com", "pairing-token")).toBe(
      "https://remote.example.com/#token=pairing-token",
    );
  });

  it("preserves an explicit scheme for an IP address", () => {
    expect(buildPairingUrl("https://192.168.1.100:3773", "pairing-token")).toBe(
      "https://192.168.1.100:3773/#token=pairing-token",
    );
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it.each([
    "https://remote.example.com/pair#token=pairing-token",
    "t3code://pair?pairingUrl=https%3A%2F%2Fremote.example.com",
    "t3codejp://other?pairingUrl=https%3A%2F%2Fremote.example.com",
    "t3codejp://pair/other?pairingUrl=https%3A%2F%2Fremote.example.com",
    "t3codejp://pair?pairingUrl=",
    "not a URL",
  ])("preserves payloads that are not supported pairing app links: %s", (payload) => {
    expect(extractPairingUrlFromQrPayload(`  ${payload}  `)).toBe(payload);
  });

  it.each(["t3codejp", "t3codejp-dev"])(
    "unwraps %s deep links that carry an encoded pairing url",
    (scheme) => {
      expect(
        extractPairingUrlFromQrPayload(
          `${scheme}://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token`,
        ),
      ).toBe("https://remote.example.com/pair#token=pairing-token");
    },
  );
});

describe("parsePairingUrl", () => {
  it.each(["t3codejp", "t3codejp-dev"])(
    "reads pasted %s pairing links into backend host fields",
    (scheme) => {
      expect(
        parsePairingUrl(
          `${scheme}://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token`,
        ),
      ).toEqual({
        host: "https://remote.example.com",
        code: "pairing-token",
      });
    },
  );

  it("reads hosted pairing links into backend host fields", () => {
    expect(
      parsePairingUrl(
        "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
    });
  });
});
