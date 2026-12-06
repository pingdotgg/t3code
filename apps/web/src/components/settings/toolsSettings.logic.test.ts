import {
  ProviderDriverKind,
  type AgentMcpServer,
  type McpGatewayServer,
  type McpServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyMcpServerGroup,
  configOf,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInT3,
  mcpServerNote,
  sortAgentMcpServers,
} from "./toolsSettings.logic";

const httpConfig = (
  url: string,
  options?: {
    enabled?: boolean;
    headers?: Array<{ name: string; value: string; sensitive: boolean }>;
  },
): McpServerConfig => ({
  enabled: options?.enabled ?? true,
  transport: {
    type: "http",
    url,
    headers: options?.headers ?? [],
  },
});

const stdioConfig = (command: string, args: Array<string> = []): McpServerConfig => ({
  enabled: true,
  transport: { type: "stdio", command, args, env: [] },
});

const gatewayServer = (
  name: string,
  signIn: McpGatewayServer["signIn"],
  unavailable?: McpGatewayServer["unavailable"],
  summary = `https://example.com/${name}/mcp`,
): McpGatewayServer => ({
  name,
  summary,
  signIn,
  ...(unavailable === undefined ? {} : { unavailable }),
});

describe("toolsSettings.logic", () => {
  it("groups and sorts MCP servers by state, keeping active rows ahead of unavailable ones", () => {
    const servers: Array<McpGatewayServer> = [
      gatewayServer("figma", "signed-out", "turned-off"),
      gatewayServer("grafana", "signed-out", "insecure-address"),
      gatewayServer("playwright", "no-sign-in", "runs-locally", "npx @playwright/mcp"),
      gatewayServer("context7", "no-sign-in"),
      gatewayServer("logs", "unreachable"),
      gatewayServer("sentry", "signed-out"),
      gatewayServer("platform-docs", "signed-out"),
      gatewayServer("notion", "signed-in", "turned-off"),
      gatewayServer("linear", "signed-in"),
    ];

    const grouped = groupMcpServers(servers);
    expect(grouped.showGroupHeaders).toBe(true);
    expect(grouped.groups.map((entry) => [entry.group, entry.servers.map((s) => s.name)])).toEqual([
      ["signed-in", ["linear", "notion"]],
      ["needs-sign-in", ["platform-docs", "sentry"]],
      ["other", ["logs", "context7", "playwright", "grafana", "figma"]],
    ]);
  });

  it("hides group headings only when every server is in the other group", () => {
    const onlyOther = groupMcpServers([
      gatewayServer("context7", "no-sign-in"),
      gatewayServer("playwright", "no-sign-in", "runs-locally"),
    ]);
    expect(onlyOther.showGroupHeaders).toBe(false);

    const onlySignedIn = groupMcpServers([gatewayServer("linear", "signed-in")]);
    expect(onlySignedIn.showGroupHeaders).toBe(true);

    const onlyNeedsSignIn = groupMcpServers([gatewayServer("sentry", "signed-out")]);
    expect(onlyNeedsSignIn.showGroupHeaders).toBe(true);
  });

  it("keeps signed-in and needs-sign-in grouping while the Labs gateway is off", () => {
    expect(classifyMcpServerGroup(gatewayServer("linear", "signed-in", "labs-off"))).toBe(
      "signed-in",
    );
    expect(classifyMcpServerGroup(gatewayServer("sentry", "signed-out", "labs-off"))).toBe(
      "needs-sign-in",
    );
    expect(classifyMcpServerGroup(gatewayServer("logs", "unreachable", "labs-off"))).toBe("other");
    expect(classifyMcpServerGroup(gatewayServer("context7", "no-sign-in", "labs-off"))).toBe(
      "other",
    );
  });

  it("reports only necessary status notes and preserves held sign-in warnings", () => {
    const headersConfig = httpConfig("https://api.example.com/mcp", {
      headers: [{ name: "Authorization", value: "Bearer ${TOKEN}", sensitive: false }],
    });

    expect(mcpServerNote(gatewayServer("linear", "signed-in"), undefined)).toBeNull();
    expect(mcpServerNote(gatewayServer("linear", "signed-in", "labs-off"), undefined)).toBeNull();
    expect(mcpServerNote(gatewayServer("sentry", "signed-out"), undefined)).toBeNull();
    expect(mcpServerNote(gatewayServer("sentry", "signed-out", "labs-off"), undefined)).toBeNull();

    expect(mcpServerNote(gatewayServer("notion", "signed-in", "turned-off"), undefined)).toEqual({
      kind: "signed-in-turned-off",
      tone: "warning",
    });
    expect(mcpServerNote(gatewayServer("logs", "unreachable"), undefined)).toEqual({
      kind: "unreachable",
      tone: "error",
    });
    expect(mcpServerNote(gatewayServer("github", "no-sign-in"), headersConfig)).toEqual({
      kind: "headers",
      tone: "ready",
    });
    expect(
      mcpServerNote(gatewayServer("context7", "no-sign-in"), httpConfig("https://c.co")),
    ).toEqual({
      kind: "no-sign-in",
      tone: "ready",
    });
    expect(
      mcpServerNote(gatewayServer("playwright", "no-sign-in", "runs-locally"), undefined),
    ).toEqual({ kind: "local", tone: "ready" });
    expect(
      mcpServerNote(gatewayServer("grafana", "signed-out", "insecure-address"), undefined),
    ).toEqual({ kind: "insecure", tone: "warning" });
    expect(mcpServerNote(gatewayServer("figma", "signed-out", "turned-off"), undefined)).toEqual({
      kind: "turned-off",
      tone: "muted",
    });
  });

  it("classifies gateway-off impact only for OAuth-backed servers", () => {
    const noSignIn = gatewayServer("context7", "no-sign-in", "labs-off");
    const unreachable = gatewayServer("logs", "unreachable", "labs-off");
    const signedIn = gatewayServer("linear", "signed-in", "labs-off");
    const signedOut = gatewayServer("sentry", "signed-out", "labs-off");

    expect(gatewayOffImpact(true, [signedIn, signedOut])).toBeNull();
    expect(gatewayOffImpact(false, [noSignIn, unreachable])).toBeNull();
    expect(gatewayOffImpact(false, [signedIn, noSignIn])).toBe("use");
    expect(gatewayOffImpact(false, [signedOut, noSignIn])).toBe("sign-in");
    expect(gatewayOffImpact(false, [signedIn, signedOut])).toBe("sign-in-and-use");
  });

  it("ignores Object.prototype keys in configOf", () => {
    const configs: Record<string, McpServerConfig> = {
      linear: httpConfig("https://mcp.linear.app/mcp"),
    };
    expect(configOf(configs, "linear")).toBeDefined();
    expect(configOf(configs, "constructor")).toBeUndefined();
    expect(configOf(configs, "toString")).toBeUndefined();
  });

  it("matches imported agent servers by name or numeric suffix plus transport summary and sorts them", () => {
    const configs: Record<string, McpServerConfig> = {
      linear: httpConfig("https://mcp.linear.app/mcp"),
      "axiom-2": httpConfig("https://mcp.axiom.co/mcp"),
      playwright: stdioConfig("npx", ["-y", "@playwright/mcp"]),
    };

    const linearSame: AgentMcpServer = {
      name: "linear",
      transport: { type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
      valuesToEnter: [],
      dropped: [],
      sources: [
        { agent: "Claude", driver: ProviderDriverKind.make("claudeAgent"), file: "~/.claude.json" },
      ],
    };
    const linearDifferent: AgentMcpServer = {
      name: "linear",
      transport: { type: "http", url: "https://other.linear.app/mcp", headers: [] },
      valuesToEnter: [],
      dropped: [],
      sources: [
        { agent: "Codex", driver: ProviderDriverKind.make("codex"), file: "~/.codex/config.toml" },
      ],
    };
    const axiomSuffixed: AgentMcpServer = {
      name: "axiom",
      transport: { type: "http", url: "https://mcp.axiom.co/mcp", headers: [] },
      valuesToEnter: [],
      dropped: [],
      sources: [
        { agent: "Claude", driver: ProviderDriverKind.make("claudeAgent"), file: "~/.claude.json" },
      ],
    };
    const legacySse: AgentMcpServer = {
      name: "legacy-sse",
      unsupported: "sse",
      valuesToEnter: [],
      dropped: [],
      sources: [
        {
          agent: "Grok Build",
          driver: ProviderDriverKind.make("cursor"),
          file: "~/.cursor/mcp.json",
        },
      ],
    };

    expect(isAgentMcpServerInT3(linearSame, configs)).toBe(true);
    expect(isAgentMcpServerInT3(axiomSuffixed, configs)).toBe(true);
    expect(isAgentMcpServerInT3(linearDifferent, configs)).toBe(false);
    expect(isAgentMcpServerInT3(legacySse, configs)).toBe(false);

    const sorted = sortAgentMcpServers(
      [legacySse, linearSame, linearDifferent, axiomSuffixed],
      configs,
    );
    expect(
      sorted.map((s) => `${s.name}:${s.transport?.type ?? "none"}:${s.sources[0]!.agent}`),
    ).toEqual([
      "linear:http:Codex",
      "axiom:http:Claude",
      "linear:http:Claude",
      "legacy-sse:none:Grok Build",
    ]);
  });

  it("formats compact and detailed agent sources", () => {
    const sources: AgentMcpServer["sources"] = [
      {
        agent: "Claude",
        driver: ProviderDriverKind.make("claudeAgent"),
        file: "~/.claude.json",
        project: "/Users/dev/repos/payments",
      },
      { agent: "Codex", driver: ProviderDriverKind.make("codex"), file: "~/.codex/config.toml" },
      {
        agent: "Claude",
        driver: ProviderDriverKind.make("claudeAgent"),
        file: "~/.claude.json",
        project: "/Users/dev/repos/payments",
      },
    ];
    expect(formatAgentSourcesCompact(sources)).toBe("Claude · payments, Codex");
    expect(formatAgentSourcesDetail(sources)).toBe(
      "Claude · /Users/dev/repos/payments (~/.claude.json)\nCodex (~/.codex/config.toml)",
    );
  });
});
