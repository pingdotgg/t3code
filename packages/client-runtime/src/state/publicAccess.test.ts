import { describe, expect, it } from "vite-plus/test";

import {
  publicAccessAdvertisedEndpoint,
  publicAccessDraftFromSettings,
  publicAccessTunnelIsEphemeral,
  resolvePublicAccessDraft,
} from "./publicAccess.ts";

describe("resolvePublicAccessDraft", () => {
  it("round-trips settings through a draft", () => {
    const settings = { tunnel: { provider: "zrok", name: "hooks" } } as const;
    const result = resolvePublicAccessDraft(publicAccessDraftFromSettings(settings));
    expect(result).toEqual({ ok: true, settings, insecure: false });
  });

  it("normalizes a custom URL and flags http", () => {
    const base = publicAccessDraftFromSettings(undefined);
    expect(resolvePublicAccessDraft({ ...base, mode: "url", url: "http://host.test/" })).toEqual({
      ok: true,
      settings: { url: "http://host.test" },
      insecure: true,
    });
    expect(resolvePublicAccessDraft({ ...base, mode: "url", url: "host.test" })).toEqual({
      ok: false,
      reason: "invalid-url",
    });
  });

  it("keeps only the fields the provider uses and clears when off", () => {
    const base = { ...publicAccessDraftFromSettings(undefined), name: "x", port: 10000 };
    expect(resolvePublicAccessDraft({ ...base, mode: "tunnel", provider: "cloudflared" })).toEqual({
      ok: true,
      settings: { tunnel: { provider: "cloudflared" } },
      insecure: false,
    });
    expect(
      resolvePublicAccessDraft({ ...base, mode: "tunnel", provider: "tailscale-funnel" }),
    ).toMatchObject({ settings: { tunnel: { provider: "tailscale-funnel", port: 10000 } } });
    expect(resolvePublicAccessDraft({ ...base, mode: "off" })).toMatchObject({ settings: null });
  });

  it("moves a saved port Funnel no longer offers to the default", () => {
    const settings = { tunnel: { provider: "tailscale-funnel", port: 443 } } as const;
    expect(publicAccessDraftFromSettings(settings).port).toBe(8443);
  });
});

describe("publicAccessTunnelIsEphemeral", () => {
  it("warns for cloudflared and unnamed zrok/ngrok, not for Funnel or named shares", () => {
    const base = { ...publicAccessDraftFromSettings(undefined), mode: "tunnel" as const };
    expect(publicAccessTunnelIsEphemeral({ ...base, provider: "cloudflared" })).toBe(true);
    expect(publicAccessTunnelIsEphemeral({ ...base, provider: "ngrok" })).toBe(true);
    expect(publicAccessTunnelIsEphemeral({ ...base, provider: "ngrok", name: "a.ngrok.app" })).toBe(
      false,
    );
    expect(publicAccessTunnelIsEphemeral({ ...base, provider: "tailscale-funnel" })).toBe(false);
  });
});

describe("publicAccessAdvertisedEndpoint", () => {
  it("is the default public endpoint only when a URL is effective", () => {
    expect(publicAccessAdvertisedEndpoint({}, "Public access")).toBeNull();
    expect(
      publicAccessAdvertisedEndpoint({ effectiveUrl: "https://h.example.com" }, "Public access"),
    ).toMatchObject({
      httpBaseUrl: "https://h.example.com",
      wsBaseUrl: "wss://h.example.com",
      reachability: "public",
      isDefault: true,
    });
  });
});
