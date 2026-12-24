import { resolveDirectPairingUrl } from "@t3tools/client-runtime/environment-access";
import { PAIR_BROWSER_EXTRA_LINK_PARAM, readHashParams } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { addBrowserExtensionExtraLinks, resolveBrowserExtensionPairingUrl } from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  it("carries other environments' pairing links whole in the browser pairing page's hash", () => {
    const page = resolveBrowserExtensionPairingUrl("http://127.0.0.1:3773", "LOCAL");
    const links = [
      "https://box.tailnet.ts.net/pair#token=A&b",
      resolveDirectPairingUrl("http://192.168.1.44:3773", "B"),
    ];
    const url = new URL(addBrowserExtensionExtraLinks(page, links));

    expect(url.pathname).toBe("/pair-browser");
    expect(url.search).toBe("");
    expect(readHashParams(url).get("token")).toBe("LOCAL");
    expect(readHashParams(url).getAll(PAIR_BROWSER_EXTRA_LINK_PARAM)).toEqual(links);
  });
});
