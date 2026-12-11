import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId } from "@t3tools/contracts";
import { encodePhoneInvite, readPhoneInvite, phoneVerificationCode } from "./tailscalePhone.ts";
import { buildPairingAppLink, readPairingAppLink, resolveRemotePairingTarget } from "./remote.ts";

describe("remote", () => {
  it("binds phone approval to the full list of distinct hosts on one tailnet", () => {
    const a = {
      url: "https://laptop.home.ts.net/",
      environmentId: EnvironmentId.make("laptop"),
      pairId: "a".repeat(43),
    };
    const b = {
      url: "https://studio.home.ts.net:8443/",
      environmentId: EnvironmentId.make("studio"),
      pairId: "b".repeat(43),
    };
    const invite = { expires: 123, hosts: [a, b] };
    const scan = readPhoneInvite(encodePhoneInvite(invite));
    expect(scan).toEqual(invite);
    const phone = { thumbprint: "c".repeat(43), attempt: "phone" };
    expect(phoneVerificationCode(invite, phone)).not.toBe(
      phoneVerificationCode({ ...invite, hosts: [a] }, phone),
    );
    for (const host of [
      { ...b, url: "https://studio.other.ts.net/" },
      { ...b, url: "http://studio.home.ts.net/" },
      { ...b, url: "https://studio.home.ts.net/oauth/" },
      { ...b, environmentId: a.environmentId },
      { ...b, pairId: a.pairId },
    ]) {
      expect(readPhoneInvite(encodePhoneInvite({ ...invite, hosts: [a, host] }))).toBeNull();
    }
  });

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
});
