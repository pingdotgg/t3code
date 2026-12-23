import { describe, expect, it } from "vite-plus/test";

import { buildPairingAppLink, readPairingAppLink, resolveRemotePairingTarget } from "./remote.ts";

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

  it("uses http for a bare LAN address", () => {
    expect(
      resolveRemotePairingTarget({
        host: "10.0.0.10:3773",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "http://10.0.0.10:3773/",
      wsBaseUrl: "ws://10.0.0.10:3773/",
    });
  });

  it.each([
    ["[fd00::10]:3773", "http://[fd00::10]:3773/"],
    ["10.0.0.10:80", "http://10.0.0.10/"],
    ["studio.local:3773", "http://studio.local:3773/"],
    ["localhost:3773", "http://localhost:3773/"],
    ["192.168.1.20", "https://192.168.1.20/"],
    ["studio.local", "https://studio.local/"],
    ["10.0.0.10:443", "https://10.0.0.10/"],
    ["[fd00::10]:443", "https://[fd00::10]/"],
    ["studio.local:443", "https://studio.local/"],
    ["203.0.113.5", "https://203.0.113.5/"],
    ["203.0.113.5:3773", "https://203.0.113.5:3773/"],
    ["[2001:db8::5]:3773", "https://[2001:db8::5]:3773/"],
    ["devbox.ts.net:3773", "https://devbox.ts.net:3773/"],
    ["studio.local.example.com:3773", "https://studio.local.example.com:3773/"],
    ["10.0.0.10.example.com", "https://10.0.0.10.example.com/"],
    ["https://10.0.0.10:3773", "https://10.0.0.10:3773/"],
  ])("resolves the host %s to %s", (host, httpBaseUrl) => {
    expect(resolveRemotePairingTarget({ host, pairingCode: "pairing-token" }).httpBaseUrl).toBe(
      httpBaseUrl,
    );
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
});
