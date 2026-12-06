import { describe, expect, it } from "vite-plus/test";

import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isPublicFaviconHost,
  isWildcardHost,
  listensOnLoopback,
} from "./hostClassification.ts";

describe("isPublicFaviconHost", () => {
  it("treats public hosts as public", () => {
    for (const host of [
      "github.com",
      "www.google.com",
      "t3.chat",
      "sub.domain.example.co.uk",
      "8.8.8.8",
      "1.1.1.1",
      "100.200.1.1",
      "172.32.0.1",
      "192.167.1.1",
      "11.0.0.1",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(true);
    }
  });

  it("detects private IPv4 ranges", () => {
    for (const host of [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "127.0.0.1",
      "192.168.1.10",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.1.1",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
  });

  it("detects the Tailscale 100.64.0.0/10 range", () => {
    for (const host of ["100.64.0.1", "100.100.100.100", "100.126.17.15", "100.127.255.255"]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
    expect(isPublicFaviconHost("100.63.255.255")).toBe(true);
    expect(isPublicFaviconHost("100.128.0.1")).toBe(true);
  });

  it("detects private host names and suffixes", () => {
    for (const host of [
      "localhost",
      "air",
      "printer.local",
      "localhost.localdomain",
      "api.internal",
      "router.home.arpa",
      "home.arpa",
      "box.tailnet.ts.net",
      "AIR.TAILE8BEA7.TS.NET",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
  });
});

describe("IPv6 bind host spellings", () => {
  it("classifies every spelling of the IPv6 wildcard address", () => {
    for (const host of [
      "::",
      "[::]",
      "::0",
      "[::0]",
      "0:0:0:0:0:0:0:0",
      "::0.0.0.0",
      "[::0.0.0.0]",
      "0:0:0:0:0:0:0.0.0.0",
    ]) {
      expect({ host, wildcard: isWildcardHost(host) }).toEqual({ host, wildcard: true });
      expect({ host, loopback: listensOnLoopback(host) }).toEqual({ host, loopback: true });
      expect({ host, private: isPrivateNetworkHost(host) }).toEqual({ host, private: true });
    }
    for (const host of ["::1", "::0.0.0.1", "::0.0.1.0", "::ffff:0.0.0.0"]) {
      expect(isWildcardHost(host), host).toBe(false);
    }
  });

  it("classifies every spelling of the IPv6 loopback address", () => {
    for (const host of [
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "::0:1",
      "::0.0.0.1",
      "[::0.0.0.1]",
      "0:0:0:0:0:0:0.0.0.1",
    ]) {
      expect({ host, loopback: isLocalLoopbackHost(host) }).toEqual({ host, loopback: true });
      expect({ host, private: isPrivateNetworkHost(host) }).toEqual({ host, private: true });
    }
    for (const host of ["::2", "1::1", "::0.0.0.0", "::0.0.1.1", "::ffff:127.0.0.1"]) {
      expect(isLocalLoopbackHost(host), host).toBe(false);
    }
  });

  it("rejects malformed dotted IPv6 suffixes", () => {
    for (const host of [
      "::0.0.0.256",
      "::0.0..0",
      "::0.0.0.01",
      "::0.0.0.-0",
      "::0.0.0.1e0",
      "::0.0.0.1:0",
      "::0.0.0.0::",
      "0:0:0:0:0:0:0:0.0.0.0",
      "0:0:0:0:0:0.0.0.1",
    ]) {
      expect(isWildcardHost(host), host).toBe(false);
      expect(isLocalLoopbackHost(host), host).toBe(false);
    }
  });
});
