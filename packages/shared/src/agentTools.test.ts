import type { McpServerConfig } from "@t3tools/contracts/agentTools";
import {
  AuthAccessWriteScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
} from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { applyThreadToolOverrides } from "./agentTools.ts";
import { resolveProjectSettings } from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const projectId = ProjectId.make("project-a");

const linear: McpServerConfig = {
  enabled: true,
  transport: { type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
};
const supabase: McpServerConfig = {
  enabled: true,
  transport: {
    type: "stdio",
    command: "npx",
    args: ["-y", "@supabase/mcp-server-supabase"],
    env: [{ name: "SUPABASE_ACCESS_TOKEN", value: "env-token", sensitive: true }],
  },
};

describe("project tools overrides", () => {
  it("merges servers per name so environment servers still reach the project", () => {
    const projectSupabase: McpServerConfig = {
      enabled: true,
      transport: { ...supabase.transport, args: ["--project-ref", "project-db"] } as never,
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { linear, supabase, sentry: linear },
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            // Replaces the environment's server of the same name.
            supabase: projectSupabase,
            // Switches an inherited server off without restating it.
            sentry: { enabled: false },
            // A switch for a server the environment no longer has is ignored,
            // including names an object inherits.
            removed: { enabled: true },
            constructor: { enabled: true },
            playwright: {
              enabled: true,
              transport: { type: "stdio", command: "npx", args: ["@playwright/mcp"], env: [] },
            },
          },
        },
      },
    } satisfies ServerSettings;

    const resolved = resolveProjectSettings(settings, projectId);

    expect(resolved.sources.mcpServers).toBe("project");
    expect(resolved.settings.mcpServers).toEqual({
      linear,
      supabase: projectSupabase,
      sentry: { ...linear, enabled: false },
      playwright: {
        enabled: true,
        transport: { type: "stdio", command: "npx", args: ["@playwright/mcp"], env: [] },
      },
    });
  });

  it("turns skills off and back on per project over the environment list", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkills: ["grill-me", "prepare-pr"],
      projectSettingsOverrides: {
        [projectId]: { disabledSkills: { "prepare-pr": false, "expo-deployment": true } },
      },
    } satisfies ServerSettings;

    expect(resolveProjectSettings(settings, projectId).settings.disabledSkills).toEqual([
      "expo-deployment",
      "grill-me",
    ]);
    expect(resolveProjectSettings(settings, null).settings.disabledSkills).toEqual([
      "grill-me",
      "prepare-pr",
    ]);
  });
});

describe("thread tool overrides", () => {
  const effective = {
    disabledSkills: ["Playwright"],
    mcpServers: { linear: { ...linear, enabled: false }, supabase },
  };

  it("lets a thread switch servers and skills either way, skipping servers settings lack", () => {
    expect(
      applyThreadToolOverrides(effective, {
        mcpServers: { linear: true, supabase: false, missing: true },
        skills: { playwright: true, "grill-me": false },
      }),
    ).toEqual({
      disabledSkills: ["grill-me"],
      mcpServers: { linear, supabase: { ...supabase, enabled: false } },
    });
  });
});

describe("mcpServers patches", () => {
  it("preserves existing grants and fails closed on a new or re-created registration", () => {
    const initial = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { linear },
      projectSettingsOverrides: { [projectId]: { mcpServers: { docs: linear } } },
    };
    const first = applyServerSettingsPatch(initial, { mcpServers: { supabase } });
    expect(first.mcpProfileScopes).toEqual({
      linear: "global",
      docs: "global",
      supabase: "disabled",
    });
    const shared = applyServerSettingsPatch(first, { mcpProfileScopes: { supabase: ["a", "b"] } });
    const concurrent = applyServerSettingsPatch(shared, {
      mcpProfileScopes: { linear: "disabled" },
    });
    const revoked = applyServerSettingsPatch(concurrent, { mcpProfileScopes: { supabase: ["b"] } });
    expect(revoked.mcpProfileScopes).toEqual({
      linear: "disabled",
      docs: "global",
      supabase: ["b"],
    });
    const removed = applyServerSettingsPatch(revoked, { mcpServers: { supabase: null } });
    expect(removed.mcpProfileScopes).not.toHaveProperty("supabase");
    expect(
      applyServerSettingsPatch(removed, { mcpServers: { supabase } }).mcpProfileScopes?.supabase,
    ).toBe("disabled");
  });

  it("assigns a new server and its selected profiles in one update", () => {
    const patch = { mcpServers: { linear }, mcpProfileScopes: { linear: ["default"] } };
    expect(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, patch).mcpProfileScopes).toEqual(
      patch.mcpProfileScopes,
    );
    expect(
      requiredScopesForServerSettingsPatch({ mcpProfileScopes: { linear: "global" } }),
    ).toEqual([AuthProvidersManageScope, AuthAccessWriteScope]);
  });
  it("replaces one server at a time and removes it with null", () => {
    const current = { ...DEFAULT_SERVER_SETTINGS, mcpServers: { linear, supabase } };
    const switched: McpServerConfig = {
      enabled: true,
      transport: { type: "http", url: "https://example.com/mcp", headers: [] },
    };

    const next = applyServerSettingsPatch(current, {
      mcpServers: { supabase: switched, linear: null },
    });

    // A stdio server edited into an http one keeps no stdio fields.
    expect(next.mcpServers).toEqual({ supabase: switched });
  });

  it("needs provider management to define a server, not to switch one for a project", () => {
    expect(requiredScopesForServerSettingsPatch({ mcpServers: { linear } })).toEqual([
      AuthProvidersManageScope,
      AuthAccessWriteScope,
    ]);
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { mcpServers: { linear } } },
      }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope, AuthAccessWriteScope]);
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrides: { [projectId]: { mcpServers: { linear: { enabled: false } } } },
      }),
    ).toEqual([AuthSettingsWriteScope]);
    // Shortening this list enables a skill, so it needs the same grant as a profile scope.
    expect(requiredScopesForServerSettingsPatch({ disabledSkills: ["grill-me"] })).toEqual([
      AuthSettingsWriteScope,
      AuthAccessWriteScope,
    ]);
  });
});
