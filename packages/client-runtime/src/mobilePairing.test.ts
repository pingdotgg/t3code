import { describe, expect, it } from "vite-plus/test";

import {
  buildMobileMigrationQrPayload,
  parseMobileMigrationQrPayload,
  readMobilePairingPayload,
} from "./mobilePairing.ts";

describe("mobilePairing migration bundles", () => {
  it("round-trips a multi-device direct/Tailscale migration QR payload", () => {
    const payload = buildMobileMigrationQrPayload([
      { label: "MacBook Pro", pairingUrl: "https://mac.tail123.ts.net#token=ABCDEF123456" },
      { label: "Linux Rig", pairingUrl: "http://192.168.1.50:3773#token=ZYXWVU987654" },
      // Duplicate origin is deduplicated
      { label: "Duplicate Mac", pairingUrl: "https://mac.tail123.ts.net#token=OTHER1234567" },
    ]);

    const parsed = parseMobileMigrationQrPayload(payload);
    expect(parsed).toEqual({
      version: 1,
      entries: [
        { label: "MacBook Pro", pairingUrl: "https://mac.tail123.ts.net/#token=ABCDEF123456" },
        { label: "Linux Rig", pairingUrl: "http://192.168.1.50:3773/#token=ZYXWVU987654" },
      ],
    });
  });

  it("ignores non-migration QR payloads and rejects entries without tokens or valid schemes", () => {
    expect(
      parseMobileMigrationQrPayload("https://mac.tail123.ts.net#token=ABCDEF123456"),
    ).toBeNull();
    expect(
      parseMobileMigrationQrPayload(
        JSON.stringify({
          akcodeMigration: 1,
          d: [
            ["Bad scheme", "javascript:alert(1)#token=123456"],
            ["Missing code", "https://mac.tail123.ts.net"],
          ],
        }),
      ),
    ).toBeNull();
  });

  it("reads akcode deep-link pairing URLs", () => {
    expect(
      readMobilePairingPayload(
        "akcode://connections/new?pairingUrl=https%3A%2F%2Fmac.tail123.ts.net%2F%23token%3DABCDEF123456",
      ),
    ).toBe("https://mac.tail123.ts.net/#token=ABCDEF123456");
  });
});
