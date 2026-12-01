import { describe, expect, it } from "vite-plus/test";

import { isSecureRelayUrl, normalizeSecureRelayUrl } from "./relayUrl.ts";

describe("normalizeSecureRelayUrl", () => {
  it("normalizes secure relay origins", () => {
    expect(normalizeSecureRelayUrl(" https://relay.example.test/// ")).toBe(
      "https://relay.example.test",
    );
    expect(normalizeSecureRelayUrl("https://relay.example.test:8443/")).toBe(
      "https://relay.example.test:8443",
    );
  });

  it.each([
    ["http://localhost:8787/", "http://localhost:8787"],
    ["http://127.0.0.1:8787///", "http://127.0.0.1:8787"],
    ["http://[::1]:8787/", "http://[::1]:8787"],
    ["http://10.0.0.5:8787", "http://10.0.0.5:8787"],
    ["http://192.168.1.42:8787/", "http://192.168.1.42:8787"],
    ["http://172.16.0.10:8787", "http://172.16.0.10:8787"],
    ["http://172.31.255.254:8787", "http://172.31.255.254:8787"],
    ["http://riparian.local:8787", "http://riparian.local:8787"],
    ["http://relay.riparian.internal:8787", "http://relay.riparian.internal:8787"],
  ])("allows HTTP for loopback and private LAN host %s", (value, expected) => {
    expect(normalizeSecureRelayUrl(value)).toBe(expected);
    expect(isSecureRelayUrl(value)).toBe(true);
  });

  it.each([
    "http://relay.example.test",
    "http://example.com",
    "http://172.15.0.1:8787",
    "http://172.32.0.1:8787",
    "http://192.169.0.1:8787",
    "https://user:password@relay.example.test",
    "https://relay.example.test/path",
  ])("rejects unsafe relay URL %s", (value) => {
    expect(normalizeSecureRelayUrl(value)).toBeNull();
    expect(isSecureRelayUrl(value)).toBe(false);
  });
});
