import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PAIR_BROWSER_EXTRA_LINK_PARAM, readHashParams } from "@t3tools/shared/remote";

import {
  addBrowserExtensionExtraLinks,
  resolveBrowserExtensionPairingUrl,
  resolveDesktopPairingUrl,
  resolveHostedPairingUrl,
} from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses direct backend pairing URLs for HTTP endpoints", () => {
    expect(resolveHostedPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBe(
      "http://192.168.1.44:3773/pair#token=PAIRCODE",
    );
  });

  it("uses hosted pairing URLs for HTTPS endpoints", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    expect(resolveHostedPairingUrl("https://host.tailnet.example.ts.net:3773", "PAIRCODE")).toBe(
      "https://preview.t3.codes/pair?host=https%3A%2F%2Fhost.tailnet.example.ts.net%3A3773#token=PAIRCODE",
    );
  });

  it("carries other environments' pairing links whole in the browser pairing page's hash", () => {
    const page = resolveBrowserExtensionPairingUrl("http://127.0.0.1:3773", "LOCAL");
    const links = [
      "https://box.tailnet.ts.net/pair#token=A&b",
      resolveDesktopPairingUrl("http://192.168.1.44:3773", "B"),
    ];
    const url = new URL(addBrowserExtensionExtraLinks(page, links));

    expect(url.pathname).toBe("/pair-browser");
    expect(url.search).toBe("");
    expect(readHashParams(url).get("token")).toBe("LOCAL");
    expect(readHashParams(url).getAll(PAIR_BROWSER_EXTRA_LINK_PARAM)).toEqual(links);
  });
});
