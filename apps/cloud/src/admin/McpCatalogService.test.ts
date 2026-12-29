import type { CabriCodeOrgMcpServer } from "@t3tools/contracts/cabricodeAdmin";
import { describe, expect, it } from "vite-plus/test";

import { compileOrgMcpPolicySettings } from "./McpCatalogService.ts";

type Server = Parameters<typeof compileOrgMcpPolicySettings>[1][number];
const server = (name: string, change: Partial<CabriCodeOrgMcpServer> = {}): Server => ({
  name,
  config: {
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: "Bearer ${TOKEN}" }],
  },
  policyMode: "approved",
  enabled: true,
  ...change,
});
const http = {
  enabled: true,
  transport: {
    type: "http",
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: "Bearer ${TOKEN}", sensitive: false }],
  },
};

describe("an org's MCP catalog as policy settings", () => {
  const catalog = [
    server("approved"),
    server("required", {
      policyMode: "required",
      config: { transport: "stdio", command: "npx", args: ["-y", "x"], env: [] },
    }),
    server("blocked", { policyMode: "blocked" }),
    server("off", { policyMode: "required", enabled: false }),
  ];
  const stdio = {
    enabled: true,
    transport: { type: "stdio", command: "npx", args: ["-y", "x"], env: [] },
  };

  it("locks the whole setting for an allowlist", () => {
    expect(compileOrgMcpPolicySettings("allowlist", catalog)).toEqual({
      mcpServers: { locked: true, value: { approved: http, required: stdio } },
    });
    // Nothing is approved, so nothing is allowed.
    expect(compileOrgMcpPolicySettings("allowlist", [])).toEqual({
      mcpServers: { locked: true, value: {} },
    });
  });

  it("locks each server alone otherwise", () => {
    expect(compileOrgMcpPolicySettings("unrestricted", catalog)).toEqual({
      "mcpServers.approved": { locked: true, value: http },
      "mcpServers.required": { locked: true, value: stdio },
    });
    expect(compileOrgMcpPolicySettings("unrestricted", [])).toEqual({});
  });
});
