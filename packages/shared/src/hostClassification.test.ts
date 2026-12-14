import { describe, expect, it } from "vite-plus/test";

import {
  isBenchmarkingAddressHost,
  isPrivateNetworkHost,
  isPublicFaviconHost,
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

describe("isBenchmarkingAddressHost", () => {
  it("matches only RFC 2544 198.18.0.0/15 addresses while keeping private-network classification", () => {
    for (const host of ["198.18.0.0", "198.18.0.1", "198.19.2.2", "198.19.255.255"]) {
      expect(isBenchmarkingAddressHost(host), host).toBe(true);
      expect(isPrivateNetworkHost(host), host).toBe(true);
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
    for (const host of [
      "198.17.255.255",
      "198.20.0.0",
      "192.168.1.3",
      "100.111.91.102",
      "t3.chat",
    ]) {
      expect(isBenchmarkingAddressHost(host), host).toBe(false);
    }
  });
});
