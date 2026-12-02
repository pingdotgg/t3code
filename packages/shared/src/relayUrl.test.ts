import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_OPENCONNECT_RELAY_URL,
  isSecureRelayUrl,
  normalizeSecureRelayUrl,
  resolveConfiguredRelayUrl,
} from "./relayUrl.ts";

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
    "http://relay.example.test",
    "https://user:password@relay.example.test",
    "https://relay.example.test/path",
  ])("rejects unsafe relay URL %s", (value) => {
    expect(normalizeSecureRelayUrl(value)).toBeNull();
    expect(isSecureRelayUrl(value)).toBe(false);
  });
});

describe("resolveConfiguredRelayUrl", () => {
  it("defaults to DEFAULT_OPENCONNECT_RELAY_URL when unset or blank", () => {
    expect(resolveConfiguredRelayUrl(undefined)).toBe(DEFAULT_OPENCONNECT_RELAY_URL);
    expect(resolveConfiguredRelayUrl("")).toBe(DEFAULT_OPENCONNECT_RELAY_URL);
    expect(resolveConfiguredRelayUrl("   ")).toBe(DEFAULT_OPENCONNECT_RELAY_URL);
  });

  it.each(["none", "NONE", " disabled ", "Off"])("opts out with %j", (value) => {
    expect(resolveConfiguredRelayUrl(value)).toBeNull();
    expect(resolveConfiguredRelayUrl(value, "https://fallback.example.test")).toBeNull();
  });

  it("normalizes explicit overrides and respects custom fallbacks", () => {
    expect(resolveConfiguredRelayUrl(" https://custom.example.test/ ")).toBe(
      "https://custom.example.test",
    );
    expect(resolveConfiguredRelayUrl("http://insecure.example.test")).toBeNull();
    expect(resolveConfiguredRelayUrl(undefined, null)).toBeNull();
    expect(resolveConfiguredRelayUrl(undefined, "")).toBeNull();
    expect(resolveConfiguredRelayUrl(undefined, "https://fallback.example.test/")).toBe(
      "https://fallback.example.test",
    );
  });
});
