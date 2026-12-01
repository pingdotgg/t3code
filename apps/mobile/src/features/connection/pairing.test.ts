import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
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

  it("pairs with the address's own origin when the address carries a query", () => {
    const pairingUrl = buildPairingUrl(
      "https://remote.example.com/?host=https%3A%2F%2Fother.example.com",
      "pairing-token",
    );

    expect(pairingUrl).toBe("https://remote.example.com/#token=pairing-token");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it.each(["t3code", "t3code-beta", "y3code"])("unwraps %s pairing links", (scheme) => {
    expect(
      extractPairingUrlFromQrPayload(
        `${scheme}://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token`,
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
  });
});

describe("parsePairingUrl", () => {
  it("preserves scope in a scanned, pasted or reconstructed pairing URL", () => {
    const base = "https://connect.example.com/e/desk";
    const raw = `${base}/pair#token=fixture%2Bcode`;
    const qr = `y3code://pair?${new URLSearchParams({ pairingUrl: raw })}`;
    expect(extractPairingUrlFromQrPayload(qr)).toBe(raw);
    expect(parsePairingUrl(qr)).toEqual({ host: base, code: "fixture+code" });
    expect(buildPairingUrl(base, "fixture+code")).toBe(`${base}#token=fixture%2Bcode`);
  });

  it.each(["/e/", "/e//desk/pair", "/e/%64esk/pair", "/e/desk/../pair", "/e/desk/other"])(
    "rejects malformed scoped URLs instead of pairing at root: %s",
    (path) => {
      const base = `https://connect.example.com${path}`;
      expect(() => parsePairingUrl(`${base}#token=code`)).toThrow("Invalid pairing link.");
      expect(() => extractPairingUrlFromQrPayload(`${base}#token=code`)).toThrow(
        "Invalid pairing link.",
      );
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
