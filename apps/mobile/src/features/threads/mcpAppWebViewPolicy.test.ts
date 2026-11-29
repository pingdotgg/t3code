import { describe, expect, it } from "vite-plus/test";

import { MCP_APP_ORIGIN_WHITELIST, shouldAllowMcpAppNavigation } from "./mcpAppWebViewPolicy";

describe("mcpAppWebViewPolicy", () => {
  it("restricts originWhitelist to about:blank and http(s) without wildcards", () => {
    expect(MCP_APP_ORIGIN_WHITELIST).toEqual(["about:blank", "https://*", "http://*"]);
    expect(MCP_APP_ORIGIN_WHITELIST).not.toContain("*");
  });

  it("blocks dangerous schemes on both Android and iOS", () => {
    const blocked = [
      "file:///etc/passwd",
      "content://com.android.providers/file",
      "intent://scan/#Intent;scheme=zxing;end",
      "javascript:alert(1)",
      "mncode://pair?token=secret",
      "t3code://pair?token=secret",
      "data:text/html,<script>alert(1)</script>",
    ];
    for (const platform of ["android", "ios"]) {
      for (const url of blocked) {
        expect(shouldAllowMcpAppNavigation({ platform, url, isTopFrame: true })).toBe(false);
        expect(shouldAllowMcpAppNavigation({ platform, url, isTopFrame: false })).toBe(false);
      }
    }
  });

  it("allows safe about:blank and http(s) loads per platform top-frame rules", () => {
    expect(
      shouldAllowMcpAppNavigation({ platform: "android", url: "about:blank", isTopFrame: true }),
    ).toBe(true);
    expect(
      shouldAllowMcpAppNavigation({
        platform: "android",
        url: "https://host.example/asset",
        isTopFrame: true,
      }),
    ).toBe(true);
    expect(
      shouldAllowMcpAppNavigation({ platform: "ios", url: "about:blank", isTopFrame: true }),
    ).toBe(true);
    expect(
      shouldAllowMcpAppNavigation({
        platform: "ios",
        url: "https://host.example/asset",
        isTopFrame: false,
      }),
    ).toBe(true);
    expect(
      shouldAllowMcpAppNavigation({
        platform: "ios",
        url: "https://evil.example/escape",
        isTopFrame: true,
      }),
    ).toBe(false);
  });
});
