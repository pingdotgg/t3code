import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  syncedItemEntryKey,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import {
  applyLocalPatchToSyncedSettings,
  mergeIncomingSyncedSettings,
  reconcileDiskSyncedSettings,
} from "@t3tools/shared/settingsSync";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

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
  it("requires local activation before old switches can enable a received MCP template", () => {
    const selfEnvId = EnvironmentId.make("notebook");
    const key = syncedItemEntryKey("mcpServers", "docs");
    const stamp = { ms: 1, counter: 0, envId: EnvironmentId.make("studio") };
    const currentSettings = { ...DEFAULT_SERVER_SETTINGS, syncSettingsEnabled: true };
    const incomingEntries = { [key]: { value: settings.mcpServers.docs, stamp } };
    const overrides = { mcpServers: { docs: true } };
    const received = mergeIncomingSyncedSettings({
      selfEnvId,
      currentSettings,
      incomingEntries,
    }).settings;
    const edit = (previousSettings: ServerSettings, patch: ServerSettingsPatch) =>
      applyLocalPatchToSyncedSettings({
        selfEnvId,
        previousSettings,
        nextSettings: applyServerSettingsPatch(previousSettings, patch),
        patch,
        nowMs: 2,
      });
    const restarted = reconcileDiskSyncedSettings({
      settings: received,
      previousSettings: null,
      envId: selfEnvId,
      nowMs: 2,
    }).settings;
    const joined = edit(restarted, { settingsSyncLocalOverrides: { [key]: false } });
    const unshared = edit(joined, { settingsSyncSharedItems: { [key]: false } });
    const paused = edit(unshared, { syncSettingsEnabled: false });
    const inherited = edit(paused, {
      projectSettingsOverrides: { [projectId]: { mcpServers: { docs: { enabled: true } } } },
    });
    for (const host of [received, restarted, joined, unshared, paused, inherited]) {
      expect(resolveAgentTools(host, projectId, overrides).servers).toEqual([]);
      expect(
        listAgentTools({ settings: host, projectId, overrides, providers: [] }).mcpServers[0]
          ?.enabled,
      ).toBe(false);
    }
    const own = edit(paused, {
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { docs: settings.mcpServers.github } },
      },
    });
    expect(resolveAgentTools(own, projectId, overrides).servers[0]?.transport).toEqual(
      settings.mcpServers.github.transport,
    );
    const active = edit(paused, { mcpServers: { docs: settings.mcpServers.docs } });
    expect(resolveAgentTools(active, projectId).servers.map((s) => s.name)).toEqual(["docs"]);
    const removed = edit(paused, { mcpServers: { docs: null } });
    const added = edit(removed, { mcpServers: { docs: settings.mcpServers.github } });
    expect(resolveAgentTools(added, projectId, overrides).servers[0]?.transport).toEqual(
      settings.mcpServers.github.transport,
    );
    const local = mergeIncomingSyncedSettings({
      selfEnvId,
      currentSettings: { ...settings, syncSettingsEnabled: true },
      incomingEntries,
    }).settings;
    expect(resolveAgentTools(local, null).servers.map((s) => s.name)).toEqual(["docs"]);
  });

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
