import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  isAgentMcpServerInT3,
  projectMcpServerNote,
  projectMcpServers,
} from "./toolsSettings.logic";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (name: string): AgentMcpServer => ({
  name,
  transport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });
});

describe("projectMcpServers", () => {
  const [one, two] = [ProjectId.make("one"), ProjectId.make("two")];
  const local = { type: "http", url: "http://localhost:4000/mcp", headers: [] } as const;
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: { notes: { enabled: false, transport }, files: saved },
    projectSettingsOverrides: {
      [one]: { mcpServers: { notes: { enabled: true } } },
      [two]: { mcpServers: { notes: { enabled: true, transport: local } } },
    },
  };
  const target = (projectId: ProjectId) => ({
    projectId,
    settings: resolveProjectSettings(settings, projectId).settings,
  });

  it("shows the project's own state, not the environment's", () => {
    const servers = projectMcpServers([target(one)]);
    expect(servers.get("notes")).toMatchObject({
      enabled: true,
      source: "project",
      projectTransport: false,
      usesEnvironmentTransport: true,
    });
    expect(servers.get("files")).toMatchObject({ enabled: true, source: "environment" });
  });

  it("keeps the environment address in use while one checkout replaces it", () => {
    expect(projectMcpServers([target(one), target(two)]).get("notes")).toMatchObject({
      enabled: true,
      source: "project",
      projectTransport: true,
      usesEnvironmentTransport: true,
      summary: null,
    });
    expect(projectMcpServers([target(two)]).get("notes")).toMatchObject({
      projectTransport: true,
      usesEnvironmentTransport: false,
    });
    const unreachable = {
      name: "notes",
      summary: "tracker.example",
      signIn: "unreachable",
    } as const;
    const noteFor = (...projects: ProjectId[]) =>
      projectMcpServerNote(
        unreachable,
        undefined,
        projectMcpServers(projects.map(target)).get("notes"),
      );
    expect(noteFor(one, two)).toMatchObject({ kind: "unreachable" });
    expect(noteFor(two)).toBeNull();
  });
});
