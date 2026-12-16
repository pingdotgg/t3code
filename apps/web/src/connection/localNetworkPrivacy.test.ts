import { describe, expect, it } from "vite-plus/test";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";

import { mayBeBlockedByMacLocalNetworkPrivacy, pairingHttpBaseUrls } from "./localNetworkPrivacy";

describe("mayBeBlockedByMacLocalNetworkPrivacy", () => {
  const transportError = new ConnectionTransientError({
    reason: "network",
    detail: "Failed to fetch remote environment endpoint (HttpClientError: Transport error).",
    via: "direct",
  });
  const check = (overrides: {
    readonly host?: string;
    readonly httpBaseUrls?: ReadonlyArray<string>;
    readonly error?: unknown;
    readonly isDesktop?: boolean;
    readonly platform?: string;
  }) =>
    mayBeBlockedByMacLocalNetworkPrivacy({
      error: "error" in overrides ? overrides.error : transportError,
      httpBaseUrls:
        overrides.httpBaseUrls ??
        pairingHttpBaseUrls({
          host: overrides.host ?? "http://192.168.1.20:3773",
          pairingCode: "ABCDEFGH",
        }),
      isDesktop: overrides.isDesktop ?? true,
      platform: overrides.platform ?? "MacIntel",
    });

  it.each([
    "http://192.168.1.20:3773",
    "10.0.0.5:3773",
    "http://169.254.3.4:3773",
    "studio.local:3773",
    "http://[fe80::1]:3773",
  ])("flags a transport failure to %s on macOS desktop", (host) => {
    expect(check({ host })).toBe(true);
  });

  it.each([
    "http://127.0.0.1:3773",
    "localhost:3773",
    "box.tail1234.ts.net",
    "http://100.100.1.2:3773",
    "example.com",
  ])("ignores %s, which Local Network privacy does not cover", (host) => {
    expect(check({ host })).toBe(false);
  });

  it("flags a saved environment when any of its tried direct addresses is on the LAN", () => {
    expect(
      check({ httpBaseUrls: ["http://100.100.1.2:3773/", "http://192.168.1.151:3773/"] }),
    ).toBe(true);
    expect(check({ httpBaseUrls: [] })).toBe(false);
  });

  it("ignores other platforms, the browser, relay failures, and failures after a response", () => {
    expect(check({ platform: "Linux x86_64" })).toBe(false);
    expect(check({ isDesktop: false })).toBe(false);
    expect(
      check({
        error: new ConnectionTransientError({ reason: "network", detail: "Down.", via: "relay" }),
      }),
    ).toBe(false);
    expect(
      check({ error: new ConnectionTransientError({ reason: "timeout", detail: "Timed out." }) }),
    ).toBe(false);
    expect(check({ error: null })).toBe(false);
  });
});
