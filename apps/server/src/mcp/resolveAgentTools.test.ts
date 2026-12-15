import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";
import {
  MEITUAN_SSO_MCP_SERVER_NAME,
  resolveBuiltInMeituanMcpServers,
} from "../meituan/meituanSsoMcpRegistration.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });
});

describe("resolveAgentTools", () => {
  it("turns off only the agents' own servers, never one T3 gives them", () => {
    const off = { ...settings, disabledAgentMcpServers: ["figma", "docs", "tracker", "figma"] };
    const tools = resolveAgentTools(off, projectId);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    // The notice and every project agree: a name T3 defines in a project is never "turned off".
    expect(resolveAgentTools(off, null).disabledAgentMcpServers).toEqual(["figma"]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });
});

describe("built-in mt-sso-mcp gate", () => {
  const selfInvocation = { command: "/usr/bin/t3", entrypoint: "/app/bin.mjs" } as const;
  const meituanOn = { ...settings, meituanIntegrationEnabled: true };

  it("exposes nothing when the Meituan integration switch is off", () => {
    expect(resolveBuiltInMeituanMcpServers(settings, selfInvocation)).toEqual([]);
    const residualOverride = { mcpServers: { "mt-sso-mcp": true } };
    const tools = resolveAgentTools(settings, projectId, residualOverride, { selfInvocation });
    expect(tools.servers.some((server) => server.name === "mt-sso-mcp")).toBe(false);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    const listed = listAgentTools({
      settings,
      projectId,
      overrides: residualOverride,
      providers: [],
      selfInvocation,
    });
    expect(listed.mcpServers.some((server) => server.name === "mt-sso-mcp")).toBe(false);
  });

  it("injects mt-sso-mcp only when enabled and self invocation is known", () => {
    expect(resolveBuiltInMeituanMcpServers(meituanOn, undefined)).toEqual([]);
    expect(resolveBuiltInMeituanMcpServers(meituanOn, selfInvocation)).toEqual([
      {
        name: MEITUAN_SSO_MCP_SERVER_NAME,
        transport: {
          type: "stdio",
          command: "/usr/bin/t3",
          args: ["/app/bin.mjs", "mt-sso-mcp"],
          env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }],
        },
      },
    ]);
    const before = JSON.stringify(meituanOn.mcpServers);
    const tools = resolveAgentTools(
      { ...meituanOn, disabledAgentMcpServers: ["mt-sso-mcp", "figma"] },
      null,
      undefined,
      { selfInvocation },
    );
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "mt-sso-mcp"]);
    expect(tools.servers.find((server) => server.name === "mt-sso-mcp")?.transport).toEqual({
      type: "stdio",
      command: "/usr/bin/t3",
      args: ["/app/bin.mjs", "mt-sso-mcp"],
      env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }],
    });
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(JSON.stringify(meituanOn.mcpServers)).toBe(before);
  });

  it("lists the built-in server and honors thread switches and user overrides", () => {
    const listed = listAgentTools({
      settings: meituanOn,
      projectId,
      overrides: { mcpServers: { "mt-sso-mcp": false } },
      providers: [],
      selfInvocation,
    });
    expect(listed.mcpServers.find((server) => server.name === "mt-sso-mcp")).toEqual({
      name: "mt-sso-mcp",
      summary: "/usr/bin/t3 /app/bin.mjs mt-sso-mcp",
      definedBy: "settings",
      settingsEnabled: true,
      enabled: false,
    });
    const disabled = resolveAgentTools(
      meituanOn,
      projectId,
      { mcpServers: { "mt-sso-mcp": false } },
      {
        selfInvocation,
      },
    );
    expect(disabled.servers.some((server) => server.name === "mt-sso-mcp")).toBe(false);
    const turnedOff = resolveAgentTools(
      { ...meituanOn, meituanIntegrationEnabled: false },
      null,
      undefined,
      {
        selfInvocation,
      },
    );
    expect(turnedOff.servers.some((server) => server.name === "mt-sso-mcp")).toBe(false);

    const userDefined = {
      ...meituanOn,
      mcpServers: {
        ...meituanOn.mcpServers,
        "mt-sso-mcp": {
          enabled: true,
          transport: { type: "stdio" as const, command: "custom-mcp", args: [], env: [] },
        },
      },
    };
    const custom = resolveAgentTools(userDefined, null, undefined, { selfInvocation });
    expect(custom.servers.find((server) => server.name === "mt-sso-mcp")?.transport).toEqual({
      type: "stdio",
      command: "custom-mcp",
      args: [],
      env: [],
    });
  });

  it("lets a project-level switch disable the built-in mt-sso-mcp", () => {
    const projectOff = {
      ...meituanOn,
      projectSettingsOverrides: {
        ...meituanOn.projectSettingsOverrides,
        [projectId]: {
          ...meituanOn.projectSettingsOverrides[projectId],
          mcpServers: {
            ...meituanOn.projectSettingsOverrides[projectId]?.mcpServers,
            "mt-sso-mcp": { enabled: false },
          },
        },
      },
    };
    const tools = resolveAgentTools(projectOff, projectId, undefined, { selfInvocation });
    expect(tools.servers.some((server) => server.name === "mt-sso-mcp")).toBe(false);
    const listed = listAgentTools({
      settings: projectOff,
      projectId,
      overrides: undefined,
      providers: [],
      selfInvocation,
    });
    expect(listed.mcpServers.find((server) => server.name === "mt-sso-mcp")).toMatchObject({
      name: "mt-sso-mcp",
      definedBy: "settings",
      settingsEnabled: false,
      enabled: false,
    });
    // Another project still sees the built-in server.
    const otherProject = resolveAgentTools(projectOff, null, undefined, { selfInvocation });
    expect(otherProject.servers.some((server) => server.name === "mt-sso-mcp")).toBe(true);
  });
});
