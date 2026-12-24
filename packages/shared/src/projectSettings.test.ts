import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "./model.ts";
import {
  clearProjectSettingsOverrides,
  hasProjectSettingsOverrides,
  resolveNewThreadEnvMode,
  resolveProjectSettings,
  resolveSendEnvMode,
  resolveSideChatModelSelection,
  resolveWorktreeCleanup,
} from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");

describe("resolveSendEnvMode", () => {
  // regression: #21404 non-git projects send from the current checkout, git repos keep their mode
  it.each(["worktree"] as const)("uses local for non-git projects requesting %s", (mode) => {
    expect(resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: false })).toBe("local");
  });

  it.each(["worktree"] as const)("preserves %s for git repositories", (mode) => {
    expect(resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: true })).toBe(mode);
    expect(
      resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: false, tracksGitRepositories: true }),
    ).toBe(mode);
  });
});

describe("resolveProjectSettings", () => {
  it("applies overrides per key and reports their source", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultAutoPull: true,
      sidebarAutoSettleAfterDays: 3,
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: false, sidebarAutoSettleAfterDays: null },
      },
    });
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.settings.defaultAutoPull).toBe(false);
    expect(resolved.settings.sidebarAutoSettleAfterDays).toBeNull();
    expect(resolved.settings.defaultThreadEnvMode).toBe(settings.defaultThreadEnvMode);
    expect(resolved.sources.defaultAutoPull).toBe("project");
    expect(resolved.sources.sidebarAutoSettleAfterDays).toBe("project");
    expect(resolved.sources.defaultThreadEnvMode).toBe("environment");
    expect(resolveProjectSettings(settings, otherProjectId).settings.defaultAutoPull).toBe(true);
  });

  it("honours the aggregate's own fields only until the server has folded them", () => {
    const aggregateModel = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
    const project = {
      defaultModelSelection: aggregateModel,
      defaultThreadEnvMode: "local" as const,
    };
    const unfolded = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: false },
      projectId,
      project,
    );
    expect(unfolded.settings.defaultModelSelection).toEqual(aggregateModel);
    expect(unfolded.settings.defaultThreadEnvMode).toBe("local");
    expect(unfolded.sources.defaultModelSelection).toBe("project");
    const overridden = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsFolded: false,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "worktree" } },
      },
      projectId,
      project,
    );
    expect(overridden.settings.defaultThreadEnvMode).toBe("worktree");
    const folded = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: true },
      projectId,
      project,
    );
    expect(folded.settings.defaultModelSelection).toBeNull();
    expect(folded.sources.defaultModelSelection).toBe("environment");
  });

  it("keeps the environment default model when the override's provider is disabled", () => {
    const envSelection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6-mini");
    const disabledSelection = createModelSelection(ProviderInstanceId.make("claudeAgent"), "opus");
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sourceControlWriterModelSelection: envSelection,
      reviewGuideModelSelection: envSelection,
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
        },
      },
      projectSettingsOverrides: {
        [projectId]: {
          defaultModelSelection: disabledSelection,
          sourceControlWriterModelSelection: disabledSelection,
          reviewGuideModelSelection: disabledSelection,
        },
      },
    });
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.settings.defaultModelSelection).toBeNull();
    expect(resolved.sources.defaultModelSelection).toBe("environment");
    expect(resolved.settings.sourceControlWriterModelSelection).toEqual(envSelection);
    expect(resolved.sources.sourceControlWriterModelSelection).toBe("environment");
    expect(resolved.settings.reviewGuideModelSelection).toEqual(envSelection);
    expect(resolved.sources.reviewGuideModelSelection).toBe("environment");
  });

  // regression: #17556 a hidden project default silently became the catalog's first model
  it.each([
    ["hidden", ["gpt-5.6-terra", "gpt-5.6-sol"], [], "gpt-6.1-sol", "environment"],
    ["visible", ["gpt-5.6-terra"], [], "gpt-5.6-sol", "project"],
  ] as const)(
    "resolves a %s project default model against the environment default",
    (_visibility, hiddenModels, customModels, expectedModel, expectedSource) => {
      const codex = ProviderInstanceId.make("codex");
      const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        defaultModelSelection: createModelSelection(codex, "gpt-6.1-sol"),
        providerInstances: {
          [codex]: { driver: ProviderDriverKind.make("codex"), config: { customModels } },
        },
        providerModelPreferences: { [codex]: { hiddenModels, modelOrder: [] } },
        projectSettingsOverrides: {
          [projectId]: { defaultModelSelection: createModelSelection(codex, "gpt-5.6-sol") },
        },
      });
      const resolved = resolveProjectSettings(settings, projectId);
      expect(resolved.settings.defaultModelSelection?.model).toBe(expectedModel);
      expect(resolved.sources.defaultModelSelection).toBe(expectedSource);
      expect(resolved.overrides.defaultModelSelection?.model).toBe("gpt-5.6-sol");
    },
  );

  it("moves text generation off an instance the project turned off", () => {
    const codex = ProviderInstanceId.make("codex");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(codex, "gpt-5"),
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [codex]: { enabled: false } } },
      },
    };
    expect(
      resolveProjectSettings(settings, projectId).settings.textGenerationModelSelection.instanceId,
    ).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      resolveProjectSettings(settings, otherProjectId).settings.textGenerationModelSelection,
    ).toEqual(settings.textGenerationModelSelection);
  });
});

describe("resolveProjectSettings with a t3.json", () => {
  it("walks project override, environment value, file, then built-in for file-backed keys", () => {
    const file = { defaultThreadEnvMode: "worktree" as const };
    const fromOverride = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "local" } },
      },
      projectId,
      null,
      file,
    );
    expect(fromOverride.settings.defaultThreadEnvMode).toBe("local");
    expect(fromOverride.sources.defaultThreadEnvMode).toBe("project");

    const fromEnvironment = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "local" },
      projectId,
      null,
      file,
    );
    expect(fromEnvironment.settings.defaultThreadEnvMode).toBe("local");
    expect(fromEnvironment.sources.defaultThreadEnvMode).toBe("environment");

    const fromFile = resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, file);
    expect(fromFile.settings.defaultThreadEnvMode).toBe("worktree");
    expect(fromFile.sources.defaultThreadEnvMode).toBe("t3.json");

    const builtIn = resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, null);
    expect(builtIn.settings.defaultThreadEnvMode).toBe("local");
    expect(builtIn.sources.defaultThreadEnvMode).toBe("environment");
    const nullOverride = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: null } as never },
      },
      projectId,
      null,
      file,
    );
    expect(nullOverride.settings.defaultThreadEnvMode).toBe("worktree");
    expect(nullOverride.sources.defaultThreadEnvMode).toBe("t3.json");
    expect(
      resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, {}).sources
        .defaultThreadEnvMode,
    ).toBe("environment");
  });
});

describe("resolveNewThreadEnvMode", () => {
  const worktreeEnvironment = resolveProjectSettings(
    { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
    projectId,
    null,
    null,
  );
  const newProject = {
    projectSettings: worktreeEnvironment,
    workspaceRoot: "/data/projects/pinball-stats",
    newProjectsRoot: "/data/projects/",
    projectHasThreads: false,
  };

  it("starts a new project's first thread in its checkout", () => {
    expect(resolveNewThreadEnvMode(newProject)).toBe("local");
    expect(
      resolveNewThreadEnvMode({
        ...newProject,
        workspaceRoot: "C:\\Data\\Projects\\Pinball-Stats",
        newProjectsRoot: "c:/data/projects",
      }),
    ).toBe("local");
  });

  it("keeps the configured default once the project has a thread or is not a new project", () => {
    expect(resolveNewThreadEnvMode({ ...newProject, projectHasThreads: true })).toBe("worktree");
    expect(resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects" })).toBe(
      "worktree",
    );
    expect(
      resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects/a/nested" }),
    ).toBe("worktree");
    expect(resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects-old/a" })).toBe(
      "worktree",
    );
    expect(resolveNewThreadEnvMode({ ...newProject, newProjectsRoot: undefined })).toBe("worktree");
  });
});

describe("projectSettingsOverrides patches", () => {
  it("replaces a project's entry, removes it with null, and drops empty entries", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        [otherProjectId]: { defaultAutoPull: false },
      },
    });
    expect(hasProjectSettingsOverrides(first)).toBe(true);
    const replaced = applyServerSettingsPatch(first, {
      projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
    });
    expect(replaced.projectSettingsOverrides[projectId]).toEqual({
      enableAgentBrowserAccess: false,
    });
    expect(replaced.projectSettingsOverrides[otherProjectId]).toEqual({ defaultAutoPull: false });
    const emptied = applyServerSettingsPatch(replaced, {
      projectSettingsOverrides: { [projectId]: {} },
    });
    expect(emptied.projectSettingsOverrides[projectId]).toBeUndefined();
    const removed = applyServerSettingsPatch(replaced, {
      projectSettingsOverrides: { [projectId]: null },
    });
    expect(removed.projectSettingsOverrides).toEqual({
      [otherProjectId]: { defaultAutoPull: false },
    });
    expect(hasProjectSettingsOverrides(DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it("derives the legacy per-key maps from the generic record", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        [otherProjectId]: { defaultProjectScripts: [] },
      },
    });
    expect(settings.projectAutoPullOverrides).toEqual({ [projectId]: true });
    expect(settings.projectAgentBrowserAccessOverrides).toEqual({ [projectId]: false });
    expect(settings.projectScriptOverrides).toEqual({ [otherProjectId]: [] });
  });

  it("translates legacy per-key patches into the generic record", () => {
    const written = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectAutoPullOverrides: { [projectId]: true },
      projectAgentBrowserAccessOverrides: { [projectId]: false, [otherProjectId]: true },
    });
    expect(written.projectSettingsOverrides).toEqual({
      [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
      [otherProjectId]: { enableAgentBrowserAccess: true },
    });
    const cleared = applyServerSettingsPatch(written, {
      projectAgentBrowserAccessOverrides: { [projectId]: null, [otherProjectId]: null },
    });
    expect(cleared.projectSettingsOverrides).toEqual({ [projectId]: { defaultAutoPull: true } });
  });
});

describe("resolveWorktreeCleanup", () => {
  it("inherits machine rules, disables one project and keeps custom rules isolated", () => {
    const machine = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      storageCleanup: {
        worktreeAfterDays: 8,
        worktreeSettledAfterDays: 2,
        worktreeKeepWhen: "any-local-files",
        worktreeOnDelete: true,
        logsAfterDays: 3,
      },
    });
    const inherited = resolveWorktreeCleanup(machine, projectId);
    expect(inherited).toMatchObject({
      worktreeSettledAfterDays: 2,
      worktreeKeepWhen: "any-local-files",
    });
    const off = applyServerSettingsPatch(machine, {
      projectSettingsOverrides: {
        [projectId]: { worktreeCleanup: { mode: "off" } },
      },
    });
    expect(resolveWorktreeCleanup(off, projectId)).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnDelete: false,
      worktreeOnMerge: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "any-local-files",
    });
    expect(resolveWorktreeCleanup(off, otherProjectId)).toEqual(inherited);
    const custom = applyServerSettingsPatch(off, {
      projectSettingsOverrides: {
        [projectId]: {
          worktreeCleanup: {
            mode: "custom",
            rules: { ...inherited, worktreeAfterDays: 15, worktreeSettledAfterDays: 0 },
          },
        },
      },
    });
    expect(resolveWorktreeCleanup(custom, projectId).worktreeAfterDays).toBe(15);
    expect(resolveWorktreeCleanup(custom, projectId).worktreeSettledAfterDays).toBe(0);
    expect(resolveWorktreeCleanup(custom, otherProjectId)).toEqual(inherited);
    expect(custom.storageCleanup.logsAfterDays).toBe(3);
    const reset = applyServerSettingsPatch(custom, {
      projectSettingsOverrides: {
        [projectId]: clearProjectSettingsOverrides(custom, projectId, ["worktreeCleanup"]),
      },
    });
    expect(resolveWorktreeCleanup(reset, projectId)).toEqual(inherited);
  });
  it("completes partial machine custom rules and preserves them across edits", () => {
    const initial = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      storageCleanup: { worktreeAfterDays: 8, worktreeSettledAfterDays: 0, worktreeOnDelete: true },
    });
    const custom = applyServerSettingsPatch(initial, {
      worktreeCleanup: { mode: "custom", rules: { worktreeOnMerge: true } },
    });
    const edited = applyServerSettingsPatch(custom, {
      worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 15 } },
    });
    expect(resolveWorktreeCleanup(edited, null)).toEqual({
      worktreeAfterDays: 15,
      worktreeSettledAfterDays: 0,
      worktreeOnDelete: true,
      worktreeOnMerge: true,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
    });
    expect(
      resolveWorktreeCleanup(applyServerSettingsPatch(edited, { worktreeCleanup: null }), null)
        .worktreeAfterDays,
    ).toBe(8);
  });
});

it("resolves and clears per-project sandbox overrides", () => {
  const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    projectSettingsOverrides: {
      [projectId]: {
        sandboxProfile: "gpu",
        sandboxBaseImage: "im-abc123",
        sandboxBaseImagePrebuilt: true,
        sandboxImageCommands: ["RUN apt-get update && apt-get install -y ripgrep"],
      },
    },
  });
  expect(resolveProjectSettings(settings, projectId).settings).toMatchObject({
    sandboxProfile: "gpu",
    sandboxBaseImage: "im-abc123",
    sandboxBaseImagePrebuilt: true,
    sandboxImageCommands: ["RUN apt-get update && apt-get install -y ripgrep"],
  });
  expect(resolveProjectSettings(settings, otherProjectId).settings).toMatchObject({
    sandboxProfile: null,
    sandboxBaseImage: null,
    sandboxBaseImagePrebuilt: false,
    sandboxImageCommands: [],
  });
  const clearedNullImage = applyServerSettingsPatch(settings, {
    projectSettingsOverrides: {
      [projectId]: {
        ...settings.projectSettingsOverrides[projectId],
        sandboxProfile: null,
        sandboxBaseImage: null,
      },
    },
  });
  expect(resolveProjectSettings(clearedNullImage, projectId).settings.sandboxProfile).toBeNull();
  expect(resolveProjectSettings(clearedNullImage, projectId).settings.sandboxBaseImage).toBeNull();
  const cleared = clearProjectSettingsOverrides(settings, projectId, [
    "sandboxProfile",
    "sandboxBaseImage",
    "sandboxBaseImagePrebuilt",
    "sandboxImageCommands",
  ]);
  const restored = applyServerSettingsPatch(settings, {
    projectSettingsOverrides: { [projectId]: cleared },
  });
  expect(resolveProjectSettings(restored, projectId).settings).toMatchObject({
    sandboxProfile: null,
    sandboxBaseImage: null,
    sandboxBaseImagePrebuilt: false,
    sandboxImageCommands: [],
  });
});

describe("sideChatModelSelection", () => {
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claudeAgent");
  const makeProvider = (input: {
    instanceId: ProviderInstanceId;
    driver: string;
    enabled?: boolean;
    installed?: boolean;
    authStatus?: ServerProvider["auth"]["status"];
    availability?: ServerProvider["availability"];
    models: ReadonlyArray<
      string | { slug: string; aliases?: ReadonlyArray<string>; isCustom?: boolean }
    >;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    version: null,
    status: "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: input.authStatus ?? "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((entry, index) => {
      const spec = typeof entry === "string" ? { slug: entry } : entry;
      return {
        slug: spec.slug,
        name: spec.slug,
        ...(spec.aliases ? { aliases: [...spec.aliases] } : {}),
        isCustom: spec.isCustom ?? false,
        ...(index === 0 ? { isDefault: true } : {}),
        capabilities: {},
      };
    }),
    slashCommands: [],
    skills: [],
  });

  it("resolves project overrides, explicit parent-thread null overrides, and guards", () => {
    const envSideChat = createModelSelection(codex, "gpt-5.4-mini");
    const projectSideChat = createModelSelection(claude, "claude-haiku");
    const base = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sideChatModelSelection: envSideChat,
      projectSettingsOverrides: { [projectId]: { sideChatModelSelection: projectSideChat } },
    });
    expect(resolveProjectSettings(base, projectId).settings.sideChatModelSelection).toEqual(
      projectSideChat,
    );
    expect(resolveProjectSettings(base, projectId).sources.sideChatModelSelection).toBe("project");
    expect(resolveProjectSettings(base, otherProjectId).settings.sideChatModelSelection).toEqual(
      envSideChat,
    );

    const inheritParentOverride = applyServerSettingsPatch(base, {
      projectSettingsOverrides: { [projectId]: { sideChatModelSelection: null } },
    });
    expect(
      resolveProjectSettings(inheritParentOverride, projectId).settings.sideChatModelSelection,
    ).toBeNull();
    expect(
      resolveProjectSettings(inheritParentOverride, projectId).sources.sideChatModelSelection,
    ).toBe("project");

    const disabledProjectProvider = applyServerSettingsPatch(base, {
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: { [claude]: { enabled: false } },
          sideChatModelSelection: projectSideChat,
        },
      },
    });
    expect(
      resolveProjectSettings(disabledProjectProvider, projectId).settings.sideChatModelSelection,
    ).toEqual(envSideChat);

    const hiddenModel = applyServerSettingsPatch(base, {
      providerModelPreferences: { [claude]: { hiddenModels: ["claude-haiku"], modelOrder: [] } },
    });
    expect(resolveProjectSettings(hiddenModel, projectId).settings.sideChatModelSelection).toEqual(
      envSideChat,
    );
  });

  it("resolves configured side chat models when usable and falls back to the parent otherwise", () => {
    const parent = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "xhigh" },
    ]);
    const configured = createModelSelection(claude, "claude-haiku", [
      { id: "effort", value: "low" },
    ]);
    const providers = [
      makeProvider({ instanceId: codex, driver: "codex", models: ["gpt-5.4"] }),
      makeProvider({
        instanceId: claude,
        driver: "claudeAgent",
        models: [{ slug: "claude-haiku", aliases: ["haiku"] }],
      }),
    ];

    expect(
      resolveSideChatModelSelection({
        settings: DEFAULT_SERVER_SETTINGS,
        providers,
        projectId: null,
        parentModelSelection: parent,
      }),
    ).toEqual(parent);

    const pinned = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sideChatModelSelection: configured,
    });
    expect(
      resolveSideChatModelSelection({
        settings: pinned,
        providers,
        projectId: null,
        parentModelSelection: parent,
      }),
    ).toEqual(configured);

    const aliased = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sideChatModelSelection: createModelSelection(claude, "haiku", [
        { id: "effort", value: "low" },
      ]),
    });
    expect(
      resolveSideChatModelSelection({
        settings: aliased,
        providers,
        projectId: null,
        parentModelSelection: parent,
      }),
    ).toEqual(configured);

    // Falls back on disabled, uninstalled, unauthenticated, unavailable, disallowed, or hidden/missing.
    for (const badProviders of [
      [
        providers[0]!,
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          enabled: false,
          models: ["claude-haiku"],
        }),
      ],
      [
        providers[0]!,
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          installed: false,
          models: ["claude-haiku"],
        }),
      ],
      [
        providers[0]!,
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          authStatus: "unauthenticated",
          models: ["claude-haiku"],
        }),
      ],
      [
        providers[0]!,
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          availability: "unavailable",
          models: ["claude-haiku"],
        }),
      ],
      [
        providers[0]!,
        makeProvider({ instanceId: claude, driver: "claudeAgent", models: ["claude-sonnet"] }),
      ],
    ]) {
      expect(
        resolveSideChatModelSelection({
          settings: pinned,
          providers: badProviders,
          projectId: null,
          parentModelSelection: parent,
        }),
      ).toEqual(parent);
    }

    expect(
      resolveSideChatModelSelection({
        settings: pinned,
        providers,
        projectId: null,
        parentModelSelection: parent,
        managedPolicy: {
          organization: "Acme",
          lockedSettings: [],
          limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
        },
      }),
    ).toEqual(parent);

    const hiddenCatalogModel = applyServerSettingsPatch(pinned, {
      providerModelPreferences: { [claude]: { hiddenModels: ["claude-haiku"], modelOrder: [] } },
    });
    expect(
      resolveSideChatModelSelection({
        settings: hiddenCatalogModel,
        providers,
        projectId: null,
        parentModelSelection: parent,
      }),
    ).toEqual(parent);

    const customEvenIfHidden = applyServerSettingsPatch(hiddenCatalogModel, {
      providerInstances: {
        [claude]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { customModels: ["claude-haiku"] },
        },
      },
    });
    expect(
      resolveSideChatModelSelection({
        settings: customEvenIfHidden,
        providers,
        projectId: null,
        parentModelSelection: parent,
      }),
    ).toEqual(configured);
  });
});
