import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { scopedSettingsAreMixed } from "../scopedSettings.ts";
import { settingAvailability } from "../settingSwitch.ts";
import {
  listProjectOverrides,
  planAutoSettleSettingsSync,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  scopedSettingsSource,
  selectScopedSettingsEnvironments,
  settingsFilterScope,
  toggleSettingsEnvironment,
} from "./scopedServerSettings.ts";

function environment(
  id: string,
  options: {
    connected?: boolean;
    loaded?: boolean;
    settings?: Partial<ServerSettings>;
  } = {},
) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: {
      phase: options.connected === false ? ("offline" as const) : ("connected" as const),
    },
    serverConfig:
      options.loaded === false
        ? null
        : {
            settings: { ...DEFAULT_SERVER_SETTINGS, ...options.settings },
          },
  };
}

const laptop = environment("Laptop");
const server = environment("Server");
const offline = environment("Offline", { connected: false });
const loading = environment("Loading", { loaded: false });
const environments = [laptop, server, offline, loading];

const projectId = ProjectId.make("project");
const laptopProjectId = ProjectId.make("laptop-project");
const member = { environmentId: server.environmentId, id: projectId };
const laptopMember = { environmentId: laptop.environmentId, id: laptopProjectId };
const all = settingsFilterScope(environments, null);
const named = {
  kind: "environment" as const,
  label: server.label,
  environmentIds: [server.environmentId],
  members: [],
};
const project = settingsFilterScope([server, laptop], [member, laptopMember]);
const checkout = settingsFilterScope([server], [member]);

describe("scoped settings targets", () => {
  it("uses the named environment even when a different primary is available", () => {
    const selected = selectScopedSettingsEnvironments(named, environments, laptop.environmentId);
    expect(selected.environments).toEqual([server]);
    expect(selected.environment).toBe(server);
  });

  it("keeps an offline named environment selected without falling back to primary", () => {
    const scope = { ...named, label: offline.label, environmentIds: [offline.environmentId] };
    const selected = selectScopedSettingsEnvironments(scope, environments, laptop.environmentId);
    expect(selected.environments).toEqual([offline]);
    expect(selected.connectedEnvironments).toEqual([]);
    expect(selected.environment).toBeNull();
    expect(
      planScopedSettingsPatch(scope, environments, { enableProviderUpdateChecks: false }),
    ).toMatchObject({
      serverWrites: [],
      unavailableReason: "Connect Offline to save this setting.",
    });
  });

  it("reports config pending only until a selected environment has its first config", () => {
    const pending = (target: Parameters<typeof selectScopedSettingsEnvironments>[1][number]) =>
      selectScopedSettingsEnvironments(settingsFilterScope([target], null), [target], null)
        .configPending;
    expect(pending(loading)).toBe(true);
    expect(pending({ ...offline, connection: { phase: "connecting" } })).toBe(true);
    expect(pending({ ...loading, connection: { phase: "reconnecting" } })).toBe(false);
    expect(pending(offline)).toBe(false);
    expect(selectScopedSettingsEnvironments(all, environments, null).configPending).toBe(false);
  });

  it("resolves each member's effective settings and source at project scope", () => {
    const overridden = environment("Server", {
      settings: {
        defaultAutoPull: false,
        projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
      },
    });
    const targets = resolveScopedSettingsTargets(project, [laptop, overridden]);
    expect(targets.map((target) => [target.projectId, target.settings.defaultAutoPull])).toEqual([
      [projectId, true],
      [laptopProjectId, false],
    ]);
    expect(scopedSettingsSource(targets, ["defaultAutoPull"])).toBe("mixed");
    expect(scopedSettingsSource([targets[0]!], ["defaultAutoPull"])).toBe("project");
    expect(scopedSettingsSource(targets, ["enableProviderUpdateChecks"])).toBe("environment");
    expect(scopedSettingsAreMixed(targets, ["defaultAutoPull"])).toBe(true);
  });
});

describe("scoped settings writes", () => {
  it("keeps an automatic worktree base distinct from inheriting the environment branch", () => {
    const host = environment("Server", { settings: { defaultWorktreeBaseBranch: "release" } });
    const update = planScopedSettingsPatch(checkout, [host], { defaultWorktreeBaseBranch: null });
    const automatic = environment("Server", {
      settings: applyServerSettingsPatch(
        host.serverConfig!.settings,
        update.serverWrites[0]!.patch,
      ),
    });
    expect(
      resolveScopedSettingsTargets(checkout, [automatic])[0]?.settings.defaultWorktreeBaseBranch,
    ).toBeNull();
    const reset = planScopedSettingsClear(checkout, [automatic], ["defaultWorktreeBaseBranch"]);
    expect(reset.serverWrites[0]?.patch.projectSettingsOverrides).toEqual({ [projectId]: null });
  });

  it("edits the effective machine policy without changing other machines' rules", () => {
    const custom = environment("Laptop", {
      settings: {
        worktreeCleanup: {
          mode: "custom",
          rules: {
            worktreeAfterDays: 12,
            worktreeSettledAfterDays: null,
            worktreeOnDelete: true,
            worktreeOnMerge: true,
            worktreeUnchanged: false,
            worktreeKeepWhen: "uncommitted-changes",
          },
        },
      },
    });
    const disabled = environment("Server", {
      settings: { worktreeCleanup: { mode: "off" } },
    });
    const targets = [custom, disabled];
    const plan = planScopedSettingsPatch(all, targets, {
      storageCleanup: { worktreeOnDelete: false },
    });
    const policies = plan.serverWrites.map((write, index) =>
      resolveWorktreeCleanup(
        applyServerSettingsPatch(targets[index]!.serverConfig!.settings, write.patch),
        null,
      ),
    );
    expect(policies).toEqual([
      {
        worktreeAfterDays: 12,
        worktreeSettledAfterDays: null,
        worktreeOnDelete: false,
        worktreeOnMerge: true,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      },
      {
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
        worktreeOnDelete: false,
        worktreeOnMerge: false,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      },
    ]);
  });

  it("writes an aggregate preference only to connected environments with loaded configuration", () => {
    expect(
      planScopedSettingsPatch(all, environments, {
        enableProviderUpdateChecks: false,
      }).serverWrites.map((write) => write.environmentId),
    ).toEqual([laptop.environmentId, server.environmentId]);
  });

  it("plans client keys for this device alongside server keys", () => {
    const plan = planScopedSettingsPatch(named, environments, {
      diffIgnoreWhitespace: false,
      enableProviderUpdateChecks: false,
    });
    expect(plan.clientPatch).toEqual({ diffIgnoreWhitespace: false });
    expect(plan.serverWrites.map((write) => write.patch)).toEqual([
      { enableProviderUpdateChecks: false },
    ]);
  });

  it("writes project overrides into each member's entry on its environment", () => {
    const withExisting = environment("Server", {
      settings: {
        projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
      },
    });
    const plan = planScopedSettingsPatch(project, [laptop, withExisting], {
      defaultAutoPull: true,
    });
    expect(plan.unavailableReason).toBeNull();
    expect(plan.serverWrites).toEqual([
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: expect.anything(),
        patch: {
          projectSettingsOverrides: {
            [projectId]: { enableAgentBrowserAccess: false, defaultAutoPull: true },
          },
        },
      },
      {
        environmentId: laptop.environmentId,
        label: laptop.label,
        previous: expect.anything(),
        patch: { projectSettingsOverrides: { [laptopProjectId]: { defaultAutoPull: true } } },
      },
    ]);
    expect(
      planScopedSettingsPatch(checkout, [laptop, server], { defaultAutoPull: true }),
    ).toMatchObject({
      serverWrites: [{ environmentId: server.environmentId }],
    });
  });

  it("keeps each project's other cleanup rules when changing one rule across machines", () => {
    const machine = environment("Laptop", {
      settings: {
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeAfterDays: 30 },
      },
    });
    const customized = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: {
            defaultAutoPull: true,
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: 8,
                worktreeSettledAfterDays: null,
                worktreeOnDelete: false,
                worktreeOnMerge: true,
                worktreeUnchanged: false,
                worktreeKeepWhen: "uncommitted-changes",
              },
            },
          },
        },
      },
    });
    const plan = planScopedSettingsPatch(project, [machine, customized], {
      worktreeCleanup: { mode: "custom", rules: { worktreeOnDelete: true } },
    });
    const settledPlan = planScopedSettingsPatch(project, [machine, customized], {
      worktreeCleanup: { mode: "custom", rules: { worktreeSettledAfterDays: 0 } },
    });
    expect(
      settledPlan.serverWrites.map((write) => write.patch.projectSettingsOverrides),
    ).toMatchObject([
      { [projectId]: { worktreeCleanup: { rules: { worktreeSettledAfterDays: 0 } } } },
      { [laptopProjectId]: { worktreeCleanup: { rules: { worktreeSettledAfterDays: 0 } } } },
    ]);
    expect(plan.serverWrites.map((write) => write.patch.projectSettingsOverrides)).toEqual([
      {
        [projectId]: {
          defaultAutoPull: true,
          worktreeCleanup: {
            mode: "custom",
            rules: {
              worktreeAfterDays: 8,
              worktreeSettledAfterDays: null,
              worktreeOnDelete: true,
              worktreeOnMerge: true,
              worktreeUnchanged: false,
              worktreeKeepWhen: "uncommitted-changes",
            },
          },
        },
      },
      {
        [laptopProjectId]: {
          worktreeCleanup: {
            mode: "custom",
            rules: {
              worktreeAfterDays: 30,
              worktreeSettledAfterDays: null,
              worktreeOnDelete: true,
              worktreeOnMerge: false,
              worktreeUnchanged: false,
              worktreeKeepWhen: "uncommitted-changes",
            },
          },
        },
      },
    ]);
    expect(
      planScopedSettingsClear(checkout, [customized], ["worktreeCleanup"]).serverWrites[0]?.patch,
    ).toEqual({
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
    });
    expect(
      planScopedSettingsPatch(project, [machine, customized], {
        storageCleanup: { browserArtifactsAfterDays: 8 },
      }).serverWrites,
    ).toEqual([]);
  });

  it("refuses environment-wide keys at project scope", () => {
    expect(
      planScopedSettingsPatch(project, environments, { enableProviderUpdateChecks: false }),
    ).toMatchObject({
      serverWrites: [],
      unavailableReason: "This setting is environment-wide and cannot be overridden by a project.",
    });
  });

  // regression: #35093 client settings saved in project scope overwrote the global default
  it("refuses client-only keys at project scope", () => {
    for (const scope of [project, checkout]) {
      expect(
        planScopedSettingsPatch(scope, environments, {
          browserDefaultViewport: { _tag: "freeform", width: 1440, height: 900 },
        }),
      ).toMatchObject({
        clientPatch: {},
        hasClientWrite: false,
        serverWrites: [],
        unavailableReason:
          "This setting is environment-wide and cannot be overridden by a project.",
      });
      expect(
        planScopedSettingsPatch(
          scope,
          environments,
          { fontSizeInterface: 15 },
          { deviceOnly: true },
        ),
      ).toMatchObject({ clientPatch: { fontSizeInterface: 15 }, unavailableReason: null });
    }
  });

  it("clears overrides per member and removes an emptied entry", () => {
    const withOverrides = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        },
      },
    });
    const plan = planScopedSettingsClear(checkout, [laptop, withOverrides], ["defaultAutoPull"]);
    expect(plan.serverWrites).toEqual([
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: expect.anything(),
        patch: { projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } } },
      },
    ]);
    expect(
      planScopedSettingsClear(
        checkout,
        [laptop, withOverrides],
        ["defaultAutoPull", "enableAgentBrowserAccess"],
      ).serverWrites[0]?.patch,
    ).toEqual({ projectSettingsOverrides: { [projectId]: null } });
  });

  it("resets one field of an object override and keeps the project's other fields", () => {
    const writingOverride = (followChangeRequestTemplates: boolean) =>
      environment("Server", {
        settings: {
          projectSettingsOverrides: {
            [projectId]: {
              sourceControlWritingStyle: {
                mode: "custom",
                customInstructions: "Keep it short.",
                followChangeRequestTemplates,
              },
            },
          },
        },
      });
    const customized = writingOverride(false);
    const clear = (target: ReturnType<typeof environment>) =>
      planScopedSettingsClear(checkout, [laptop, target], ["sourceControlWritingStyle"], {
        field: "followChangeRequestTemplates",
      }).serverWrites[0]?.patch;

    expect(clear(customized)).toEqual({
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "custom",
            customInstructions: "Keep it short.",
            followChangeRequestTemplates: true,
          },
        },
      },
    });
    expect(
      listProjectOverrides(
        [writingOverride(true)],
        ["sourceControlWritingStyle"],
        "followChangeRequestTemplates",
      ),
    ).toEqual([]);
    expect(
      listProjectOverrides(
        [customized],
        ["sourceControlWritingStyle"],
        "followChangeRequestTemplates",
      ),
    ).toEqual([{ environmentId: server.environmentId, projectId }]);
  });

  it("resets the writing mode of a project and keeps its pull request templates choice", () => {
    const writingOverride = (mode: "custom" | "repo_conventions") =>
      environment("Server", {
        settings: {
          projectSettingsOverrides: {
            [projectId]: {
              sourceControlWritingStyle: {
                mode,
                customInstructions: mode === "custom" ? "Keep it short." : "",
                followChangeRequestTemplates: false,
              },
            },
          },
        },
      });
    const writingRow = ["mode", "customInstructions"];

    expect(
      planScopedSettingsClear(
        checkout,
        [laptop, writingOverride("custom")],
        ["sourceControlWritingStyle"],
        { field: writingRow },
      ).serverWrites[0]?.patch,
    ).toEqual({
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "repo_conventions",
            customInstructions: "",
            followChangeRequestTemplates: false,
          },
        },
      },
    });
    expect(
      listProjectOverrides(
        [writingOverride("repo_conventions")],
        ["sourceControlWritingStyle"],
        writingRow,
      ),
    ).toEqual([]);
    expect(
      listProjectOverrides([writingOverride("custom")], ["sourceControlWritingStyle"], writingRow),
    ).toEqual([{ environmentId: server.environmentId, projectId }]);
  });

  it("never substitutes an environment-default write for an invalid scope", () => {
    const scope = {
      kind: "unavailable" as const,
      message: "This environment is no longer available.",
      environmentIds: [],
      members: [],
    };
    const plan = planScopedSettingsPatch(scope, environments, { enableAgentBrowserAccess: false });
    expect(plan.serverWrites).toEqual([]);
    expect(plan.hasClientWrite).toBe(false);
    expect(plan.unavailableReason).not.toBeNull();
  });
});

describe("partial object patches at project scope", () => {
  it("completes a writing style field patch from the target's effective value", () => {
    const customized = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: {
            sourceControlWritingStyle: {
              mode: "custom",
              customInstructions: "Keep it short.",
              followChangeRequestTemplates: false,
            },
          },
        },
      },
    });
    const plan = planScopedSettingsPatch(checkout, [customized], {
      sourceControlWritingStyle: { customInstructions: "Be terse." },
    });
    expect(plan.serverWrites[0]?.patch).toEqual({
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "custom",
            customInstructions: "Be terse.",
            followChangeRequestTemplates: false,
          },
        },
      },
    });
  });
});

describe("model selection patches at project scope", () => {
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claudeAgent");
  const saved = {
    instanceId: codex,
    model: "gpt-5.6",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const customized = environment("Server", {
    settings: {
      projectSettingsOverrides: {
        [projectId]: {
          defaultModelSelection: saved,
          sourceControlWriterModelSelection: saved,
          reviewGuideModelSelection: saved,
          textGenerationModelSelection: saved,
        },
      },
    },
  });

  // regression: #16581 changing a project's model kept the old model's options
  it("replaces old options when changing model selections", () => {
    const plan = planScopedSettingsPatch(checkout, [customized], {
      defaultModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      sourceControlWriterModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      reviewGuideModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      textGenerationModelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
    });
    expect(plan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      sourceControlWriterModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      reviewGuideModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      textGenerationModelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
    });
  });
});

describe("environments that refuse a setting", () => {
  const managedPolicy = {
    organization: "Example Corp",
    lockedSettings: ["defaultAutoPull"],
    limits: { maxRuntimeMode: "auto" as const },
  };
  const locked = { ...server, serverConfig: { ...server.serverConfig!, managedPolicy } };
  const canWrite = () => true;
  const patches = (plan: ReturnType<typeof planScopedSettingsPatch>) =>
    plan.serverWrites.map((write) => [write.label, write.patch]);

  it("sends each environment only what it allows and names the rest", () => {
    const patch = { defaultAutoPull: true, enableAgentBrowserAccess: false };
    const plan = planScopedSettingsPatch(all, [laptop, locked], patch, { canWrite });
    expect(patches(plan)).toEqual([
      [laptop.label, patch],
      [server.label, { enableAgentBrowserAccess: false }],
    ]);
    expect(plan.leftOut).toEqual([
      {
        environmentId: server.environmentId,
        projectId: null,
        label: server.label,
        settings: ["defaultAutoPull"],
        reason: "Managed by Example Corp.",
      },
    ]);
    const readOnly = planScopedSettingsPatch(all, [laptop, server], patch, {
      canWrite: (environmentId) => environmentId === laptop.environmentId,
    });
    expect(patches(readOnly)).toEqual([[laptop.label, patch]]);
  });

  it("splits a project's changes and resets the same way", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: false, enableAgentBrowserAccess: false },
      },
    };
    const customized = { ...locked, serverConfig: { ...locked.serverConfig, settings } };
    const reset = planScopedSettingsClear(
      project,
      [customized],
      ["defaultAutoPull", "enableAgentBrowserAccess"],
      { canWrite },
    );
    expect(patches(reset)).toEqual([
      [server.label, { projectSettingsOverrides: { [projectId]: { defaultAutoPull: false } } }],
    ]);
    const change = planScopedSettingsPatch(
      project,
      [laptop, customized],
      { defaultAutoPull: true },
      { canWrite },
    );
    expect(change.serverWrites.map(({ label }) => label)).toEqual([laptop.label]);
  });

  it("names a checkout that can't run the chosen model and keeps its selection", () => {
    const plan = planScopedSettingsPatch(
      project,
      [laptop, server],
      { defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" } },
      { refuses: (target) => (target.projectId === projectId ? "Model unavailable" : null) },
    );
    expect(plan.serverWrites.map(({ label }) => label)).toEqual([laptop.label]);
    expect(plan.leftOut).toMatchObject([
      {
        label: server.label,
        projectId,
        settings: ["defaultModelSelection"],
        reason: "Model unavailable",
      },
    ]);
  });

  it("leaves out an environment whose ceiling is below the chosen permissions", () => {
    const change = (defaultRuntimeMode: "auto" | "full-access") =>
      planScopedSettingsPatch(all, [laptop, locked], { defaultRuntimeMode }, { canWrite });
    expect(patches(change("full-access")).map(([label]) => label)).toEqual([laptop.label]);
    expect(change("auto").leftOut).toEqual([]);
  });

  it("disables a control only when every environment refuses", () => {
    const some = resolveScopedSettingsTargets(all, [laptop, locked]);
    const access = { checkouts: null, canWrite };
    expect(settingAvailability(some, ["defaultAutoPull"], access, mSource)).toEqual({
      targets: [some[0]],
      disabled: false,
      note: "Can't change Server",
    });
    expect(settingAvailability(some.slice(1), ["defaultAutoPull"], access, mSource)).toEqual({
      targets: [some[1]],
      disabled: true,
      note: "Managed by Example Corp.",
    });
    expect(
      planScopedSettingsPatch(named, [laptop, locked], { defaultAutoPull: true }, { canWrite }),
    ).toMatchObject({ serverWrites: [], unavailableReason: "Managed by Example Corp." });
  });
});

describe("auto-settle defaults across environments", () => {
  it("copies only the auto-settle settings to the environments that differ", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 7,
      sidebarAutoSettleOnMerge: true,
    };
    const other = {
      environmentId: server.environmentId,
      label: "Other",
      settings: { ...settings, sidebarAutoSettleAfterDays: null },
    };

    const plan = planAutoSettleSettingsSync({ environmentId: laptop.environmentId, settings }, [
      { environmentId: laptop.environmentId, label: "Reference", settings },
      other,
    ]);
    expect(plan.patch).toEqual({ sidebarAutoSettleAfterDays: 7, sidebarAutoSettleOnMerge: true });
    expect(plan.mismatches).toEqual([other]);
  });

  it("keeps offline environments selected from All", () => {
    const all = [laptop.environmentId, server.environmentId, "third" as EnvironmentId].map(
      (environmentId) => ({
        environmentId,
      }),
    );
    const connected = all.filter(({ environmentId }) => environmentId !== server.environmentId);

    const selected = toggleSettingsEnvironment(null, connected, laptop.environmentId, all);
    expect(selected).toEqual(new Set([server.environmentId, "third"]));
    expect(toggleSettingsEnvironment(selected, connected, laptop.environmentId, all)).toBeNull();
  });
});
