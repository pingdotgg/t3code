import { describe, expect, it } from "vite-plus/test";

import {
  buildPairingAppLink,
  readPairingAppLink,
  RemotePairingCodeMissingError,
  RemotePairingTokenMissingError,
  RemotePairingUrlInvalidError,
  resolveRemotePairingTarget,
} from "./remote.ts";

const IROH_ENDPOINT_ID = "ab".repeat(32);

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("round-trips pairing urls through app links on every channel scheme", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink.startsWith("t3code://pair?")).toBe(true);
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("t3code:", "t3code-dev:"))).toBe(pairingUrl);
    expect(readPairingAppLink("t3code://pair")).toBeNull();
    expect(readPairingAppLink(appLink.replace("//pair?", "//pair/other?"))).toBeNull();
    expect(
      readPairingAppLink(`t3code://threads?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
    expect(
      readPairingAppLink(`https://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
  });

  it("resolves bare and app-link iroh pairing URLs without keeping path or token", () => {
    const relay = "https://relay.example.com/";
    const upperId = IROH_ENDPOINT_ID.toUpperCase();
    const bare = `iroh://${upperId}/pair?relay=${encodeURIComponent(relay)}#token=iroh-secret`;
    const expectedBase = `iroh://${IROH_ENDPOINT_ID}/?relay=${encodeURIComponent(relay)}`;
    expect(resolveRemotePairingTarget({ pairingUrl: bare })).toEqual({
      credential: "iroh-secret",
      httpBaseUrl: expectedBase,
      wsBaseUrl: expectedBase,
    });
    expect(resolveRemotePairingTarget({ pairingUrl: buildPairingAppLink(bare) })).toEqual({
      credential: "iroh-secret",
      httpBaseUrl: expectedBase,
      wsBaseUrl: expectedBase,
    });
    expect(
      resolveRemotePairingTarget({
        pairingUrl: buildPairingAppLink(bare).replace("t3code:", "t3code-dev:"),
      }),
    ).toEqual({
      credential: "iroh-secret",
      httpBaseUrl: expectedBase,
      wsBaseUrl: expectedBase,
    });
    expect(
      resolveRemotePairingTarget({
        pairingUrl: `iroh://${IROH_ENDPOINT_ID}/pair?token=query-secret`,
      }),
    ).toEqual({
      credential: "query-secret",
      httpBaseUrl: `iroh://${IROH_ENDPOINT_ID}/`,
      wsBaseUrl: `iroh://${IROH_ENDPOINT_ID}/`,
    });
    expect(
      resolveRemotePairingTarget({
        host: `iroh://${IROH_ENDPOINT_ID}/?relay=${encodeURIComponent(relay)}`,
        pairingCode: "manual-code",
      }),
    ).toEqual({
      credential: "manual-code",
      httpBaseUrl: expectedBase,
      wsBaseUrl: expectedBase,
    });
  });

  it("keeps t3code:// unchanged for non-iroh links and rejects incomplete iroh targets", () => {
    expect(() =>
      resolveRemotePairingTarget({
        pairingUrl: buildPairingAppLink("https://vps.example.com/pair#token=ABC123"),
      }),
    ).toThrow(RemotePairingUrlInvalidError);
    expect(() =>
      resolveRemotePairingTarget({
        pairingUrl: `iroh://${IROH_ENDPOINT_ID}/pair`,
      }),
    ).toThrow(RemotePairingTokenMissingError);
    expect(() =>
      resolveRemotePairingTarget({
        host: `iroh://${IROH_ENDPOINT_ID}/`,
        pairingCode: "",
      }),
    ).toThrow(RemotePairingCodeMissingError);
  });
});
