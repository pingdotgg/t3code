import { MCP_APP_MAX_HTML_BYTES, MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import { describe, expect, it } from "vite-plus/test";

import {
  buildWorkspaceAppsPayload,
  hardenWorkspaceMcpHtml,
  parseWorkspaceMcpResources,
} from "./workspaceMcpAppsHttp.ts";

describe("workspaceMcpAppsHttp", () => {
  it("parses root app and child item MCP resources and ignores non-MCP-App resources", () => {
    const { apps, sidebarItemsBySlug } = parseWorkspaceMcpResources([
      {
        uri: "ui://executor/fastigheter/index.html",
        name: "Fastigheter",
        mimeType: MCP_APP_MIME_TYPE,
      },
      {
        uri: "ui://executor/fastigheter/items/prop_sodra_hamnen",
        name: "Södra Hamnen 11",
        description: "Malmö · 1/6",
        mimeType: MCP_APP_MIME_TYPE,
      },
      {
        uri: "ui://executor/mallar/index.html",
        name: "Mallar",
        mimeType: MCP_APP_MIME_TYPE,
      },
      {
        uri: "file:///ignored.txt",
        name: "Ignored",
        mimeType: "text/plain",
      },
    ]);

    expect(apps).toEqual([
      {
        slug: "fastigheter",
        name: "Fastigheter",
        uri: "ui://executor/fastigheter/index.html",
      },
      {
        slug: "mallar",
        name: "Mallar",
        uri: "ui://executor/mallar/index.html",
      },
    ]);
    expect(sidebarItemsBySlug).toEqual({
      fastigheter: [
        {
          id: "prop_sodra_hamnen",
          label: "Södra Hamnen 11",
          subtitle: "Malmö",
          badge: "1/6",
          uri: "ui://executor/fastigheter/items/prop_sodra_hamnen",
        },
      ],
    });

    const payload = buildWorkspaceAppsPayload({
      fetchedAt: 123,
      connected: true,
      host: "executor.example.test",
      discoveredSlugs: ["fastigheter", "mallar"],
      apps,
      sidebarItemsBySlug,
    });
    expect(payload.pages).toEqual([
      {
        slug: "fastigheter",
        label: "Fastigheter",
        section: "Workspace",
        icon: "building-2",
        badge: "1",
        hasSidebarItems: true,
        uri: "ui://executor/fastigheter/index.html",
        mimeType: MCP_APP_MIME_TYPE,
      },
      {
        slug: "mallar",
        label: "Mallar",
        section: "Appar",
        icon: "app-window",
        uri: "ui://executor/mallar/index.html",
        mimeType: MCP_APP_MIME_TYPE,
      },
    ]);
  });

  it("hardens MCP App HTML with CSP + theme/cookie bootstraps and rejects oversized payloads", () => {
    const hardened = hardenWorkspaceMcpHtml("<!doctype html><html><body>hi</body></html>", {
      csp: { connectDomains: ["https://api.example.test"] },
    });
    expect(hardened).toContain('http-equiv="Content-Security-Policy"');
    expect(hardened).toContain("connect-src https://api.example.test");
    expect(hardened).toContain("document.documentElement.style.colorScheme");
    expect(hardened).toContain('Object.defineProperty(document,"cookie"');

    expect(hardenWorkspaceMcpHtml("   ", undefined)).toBeNull();
    expect(hardenWorkspaceMcpHtml("a".repeat(MCP_APP_MAX_HTML_BYTES + 1), undefined)).toBeNull();
  });
});
