import {
  browseNearbyPairingHosts,
  mobilePairingAddress,
  matchingTailscaleHost,
  nearbyPairingOrigin,
  requestTailscalePairing,
  tailscalePairingOrigin,
} from "@t3tools/client-runtime/mobile-pairing";
import { TAILSCALE_PAIRING_PATH } from "@t3tools/contracts/auth";
import { buildPairingAppLink, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it, vi } from "vite-plus/test";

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
  it.each(["t3code", "t3code-dev", "t3code-preview", "t3nitro", "t3nitro-dev"])(
    "unwraps %s:// deep links that carry an encoded pairing url",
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
  it("treats a pasted mobile link like a scan and keeps its code out of the address check", () => {
    const link = buildPairingAppLink("https://desktop.example.ts.net:8443/#token=one-time-code");
    const pasted = parsePairingUrl(link);
    expect(pasted).toEqual(parsePairingUrl(extractPairingUrlFromQrPayload(link)));
    expect(pasted.code).toBe("one-time-code");
    expect(mobilePairingAddress(pasted.host)).toEqual({
      origin: "https://desktop.example.ts.net:8443",
      suggestTailscale: true,
    });
  });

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

describe("mobilePairingAddress", () => {
  it("suggests setup for a possible VPN address and preserves the protocol used for pairing", () => {
    for (const host of ["100.101.102.103:3773", "[fd7a:115c:a1e0::1]:3773", "pc.tail.ts.net"]) {
      expect(mobilePairingAddress(host)).toEqual({
        origin: new URL(buildPairingUrl(host, "test")).origin,
        suggestTailscale: true,
      });
    }
    expect(mobilePairingAddress("pc.ts.net.example.org")?.suggestTailscale).toBe(false);
    expect(mobilePairingAddress("100.128.0.1")?.suggestTailscale).toBe(false);
  });

  it("never passes credentials or query destinations to reachability checks", () => {
    expect(mobilePairingAddress("https://user:secret@desktop.example.ts.net")).toBeNull();
    expect(mobilePairingAddress("file:///secret")).toBeNull();
    expect(mobilePairingAddress("https://pc.ts.net/pair?host=other&token=test#token=test")).toEqual(
      {
        origin: "https://pc.ts.net",
        suggestTailscale: true,
      },
    );
  });
});

describe("Tailscale account pairing", () => {
  it("accepts typed MagicDNS names and HTTPS origins without paths or credentials", () => {
    const hosts = ["work-pc.tail42.ts.net", "work-pc.tail43.ts.net"];
    expect(matchingTailscaleHost(hosts, "work-pc")).toBeNull();
    expect(matchingTailscaleHost(hosts, "work")).toBeNull();
    expect(matchingTailscaleHost(hosts.slice(0, 1), "Work-PC")).toBe(hosts[0]);
    expect(matchingTailscaleHost(hosts, "WORK-PC.tail43.ts.net.")).toBe(hosts[1]);
    expect(tailscalePairingOrigin(" Work-PC.tail42.ts.net ")).toBe("https://work-pc.tail42.ts.net");
    expect(tailscalePairingOrigin("https://pc.tail.ts.net:8443/")).toBe(
      "https://pc.tail.ts.net:8443",
    );
    for (const host of [
      "http://pc.tail.ts.net",
      "https://user:secret@pc.tail.ts.net",
      "pc.tail.ts.net/pair",
      "pc.tail.ts.net?host=other",
      "pc.tail.ts.net#token=test",
      "pc.tail.ts.net.example.org",
      "100.64.0.1",
    ]) {
      expect(tailscalePairingOrigin(host)).toBeNull();
    }
  });

  it("accepts a code from the confirmed origin only and drops late responses on cancellation", async () => {
    const origin = "https://pc.tail.ts.net:8443";
    const url = origin + TAILSCALE_PAIRING_PATH;
    const response = { ok: true, url, redirected: false, text: async () => "23456789ABCD" };
    const send = vi.fn(async (_url: string, _init: RequestInit) => response);
    vi.stubGlobal("fetch", send);
    try {
      await expect(requestTailscalePairing(origin)).resolves.toBe("23456789ABCD");
      expect(send).toHaveBeenCalledWith(
        url,
        expect.objectContaining({ method: "POST", credentials: "omit", redirect: "error" }),
      );
      send.mockResolvedValueOnce({
        ...response,
        url: "https://other.tail.ts.net" + TAILSCALE_PAIRING_PATH,
      });
      await expect(requestTailscalePairing(origin)).resolves.toBeNull();
      send.mockResolvedValueOnce({ ...response, redirected: true });
      await expect(requestTailscalePairing(origin)).resolves.toBeNull();
      send.mockResolvedValueOnce({ ...response, text: async () => "invalid code" });
      await expect(requestTailscalePairing(origin)).resolves.toBeNull();

      const controller = new AbortController();
      const pending = requestTailscalePairing(origin, controller.signal);
      controller.abort();
      expect(send.mock.lastCall?.[1].signal?.aborted).toBe(true);
      await expect(pending).resolves.toBeNull();
      send.mockClear();
      await expect(requestTailscalePairing(origin, controller.signal)).resolves.toBeNull();
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("nearby pairing suggestions", () => {
  it("accepts only a MagicDNS machine name and SRV port, never a URL or credential", () => {
    expect(nearbyPairingOrigin("Work-PC.tail42.ts.net.", 443)).toBe(
      "https://work-pc.tail42.ts.net",
    );
    expect(nearbyPairingOrigin("pc.my-net.ts.net", 8443)).toBe("https://pc.my-net.ts.net:8443");
    for (const host of [
      "100.101.102.103",
      "pc.local",
      "pc.ts.net",
      "pc.tail.ts.net.example.com",
      "https://pc.tail.ts.net",
      "user@pc.tail.ts.net",
      "pc.tail.ts.net#token=secret",
      "pc.tail.ts.net/?token=secret",
      "pc.tail.ts.net:80",
      "-pc.tail.ts.net",
      "pc..ts.net",
      "рс.tail.ts.net",
      `${"x".repeat(64)}.tail.ts.net`,
    ]) {
      expect(nearbyPairingOrigin(host, 443)).toBeNull();
    }
    for (const port of [0, -1, 0.5, 65536, NaN]) {
      expect(nearbyPairingOrigin("pc.tail.ts.net", port)).toBeNull();
    }
  });

  it("bounds a discovery burst, deduplicates it and ignores reports after cleanup", () => {
    vi.useFakeTimers();
    try {
      const stop = vi.fn();
      const publish = vi.fn();
      let report!: (host: string, port: number) => void;
      const close = browseNearbyPairingHosts((found) => {
        report = found;
        return stop;
      }, publish);
      report("pc.tail.ts.net", 443);
      report("PC.TAIL.TS.NET.", 443);
      report("pc.local", 443);
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenLastCalledWith(["https://pc.tail.ts.net"]);
      for (let i = 0; i < 20; i++) report(`other${i}.tail.ts.net`, 443);
      expect(publish).toHaveBeenCalledTimes(6);
      vi.advanceTimersByTime(5_000);
      expect(stop).toHaveBeenCalledOnce();
      close?.();
      expect(stop).toHaveBeenCalledOnce();
      const cancel = browseNearbyPairingHosts((found) => {
        report = found;
        return stop;
      }, publish);
      cancel?.();
      report("late.tail.ts.net", 443);
      vi.runAllTimers();
      expect(publish).toHaveBeenLastCalledWith(null);
      expect(stop).toHaveBeenCalledTimes(2);
      browseNearbyPairingHosts(() => undefined, publish);
      expect(publish).toHaveBeenLastCalledWith([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
