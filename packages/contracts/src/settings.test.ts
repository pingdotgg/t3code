import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { AuthProvidersManageScope } from "./auth.ts";
import { type CommandId, ProjectId, WorkspaceRootId } from "./baseSchemas.ts";
import { ProjectMutation } from "./project.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  BOT_ACTIVITY_WINDOWS,
  BOT_ENTRY_PLACEMENTS,
  botActivityWindowDurationMs,
  ClientServerSettingsPatch,
  ClientSettingsPatch,
  ClientSettingsSchema,
  ClaudeSettings,
  DEFAULT_BOT_ACTIVITY_WINDOW,
  DEFAULT_BOT_ENTRY_PLACEMENT,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
  isBotActivityWithinWindow,
  readsIdleCompactionModes,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolvePromptSuggestionPreference,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsFullWire,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("custom diff colors", () => {
  it("round trips all four colors and rejects invalid CSS values", () => {
    const diffCustomColors = {
      addition: "#16a34a",
      deletion: "#dc2626",
      modified: "#2563eb",
      conflict: "#d97706",
    };
    const input = { diffColorScheme: "custom", diffCustomColors };
    expect(decodeClientSettings(encodeClientSettings(decodeClientSettings(input)))).toMatchObject(
      input,
    );
    expect(decodeClientSettingsPatch(input)).toEqual(input);
    expect(() =>
      decodeClientSettingsPatch({
        diffCustomColors: { ...diffCustomColors, conflict: "url(https://example.com)" },
      }),
    ).toThrow();
  });
});
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("composer prediction settings", () => {
  it("enables predictions by default and preserves the saved toggle", () => {
    expect(decodeClientSettings({}).showPredictedMessages).toBe(true);
    expect(
      decodeClientSettings(
        encodeClientSettings(decodeClientSettings({ showPredictedMessages: true })),
      ).showPredictedMessages,
    ).toBe(true);
    expect(decodeClientSettingsPatch({ showPredictedMessages: false })).toEqual({
      showPredictedMessages: false,
    });
  });
});

it("preserves immediate MCM approval for old settings and validates delay seconds", () => {
  expect(decodeServerSettings({}).daxiang.approvalMonitor.mcmApprovalDelaySeconds).toBe(0);
  const patch = { daxiang: { approvalMonitor: { mcmApprovalDelaySeconds: 30 } } };
  expect(decodeClientServerSettingsPatch(patch)).toEqual(patch);
  expect(decodeServerSettings(patch).daxiang.approvalMonitor.mcmApprovalDelaySeconds).toBe(30);
  for (const delay of [-1, 0.5, 86401, Infinity, "30"]) {
    const invalid = { daxiang: { approvalMonitor: { mcmApprovalDelaySeconds: delay } } };
    expect(() => decodeClientServerSettingsPatch(invalid)).toThrow();
    expect(() => decodeServerSettings(invalid)).toThrow();
  }
});

it("loads settings and backups containing retired window capture preferences", () => {
  const current = { uiLanguage: "zh-CN" };
  const legacy = {
    ...current,
    snapShotEnabled: true,
    snapShotShortcut: { kind: "both-shift-keys" },
    snapShotSound: "camera-shutter",
  };

  expect(decodeClientSettings(legacy)).toEqual(decodeClientSettings(current));
  expect(decodeClientSettingsPatch(legacy)).toEqual(current);
});

describe("built-in preferences", () => {
  it("starts with portable preferences and preserves explicit overrides", () => {
    const preferences = {
      uiLanguage: "zh-CN",
      inAppNotificationsEnabled: true,
      showRepositoryTerminalButton: true,
      showTerminalDrawerButton: false,
      capitalizeProjectNames: false,
      effortDisplay: "label",
      appearanceContrast: 130,
      panelAnimationDurationMs: 25,
      browserLinkTarget: "app",
      browserSearchEngine: "google",
      environmentIdentificationMode: "pill",
      glassOpacity: 50,
      fontSizeInterface: 16,
      fontFamilyCode: "JetBrains Mono",
      fontFamilyTerminal: "JetBrains Mono",
      persistComposerContextStrip: true,
      contextWindowMeterEnabled: true,
      composerRichTextEnabled: false,
      followUpBehavior: "queue",
      proactivePanelsEnabled: true,
      boringSidebarEnabled: true,
      boringSidebarMultilineRows: true,
      threadPopoutWindowsEnabled: true,
      branchIssuesPlacement: "separate",
      fileTreeLayout: "vertical",
      timestampFormat: "24-hour",
      wordWrap: true,
      mathRenderingEnabled: true,
    };
    expect(decodeClientSettings({})).toMatchObject(preferences);
    const overrides = {
      uiLanguage: "en",
      showPredictedMessages: false,
      contextWindowMeterEnabled: false,
      appearanceContrast: 100,
      followUpBehavior: "steer",
      showTerminalDrawerButton: true,
      capitalizeProjectNames: true,
      panelAnimationDurationMs: 0,
      environmentIdentificationMode: "none",
      fontFamilyCode: "",
      fontFamilyTerminal: "",
      composerRichTextEnabled: true,
      threadPopoutWindowsEnabled: false,
      branchIssuesPlacement: "inline",
      fileTreeLayout: "horizontal",
      wordWrap: false,
    };
    expect(
      decodeClientSettings(encodeClientSettings(decodeClientSettings(overrides))),
    ).toMatchObject(overrides);
    expect(decodeServerSettings({})).toMatchObject({
      defaultAutoPull: true,
      defaultModelSelection: {
        instanceId: "codex",
        model: "gpt-6.1-sol",
        options: [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "serviceTier", value: "priority" },
        ],
      },
      fallbackModelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
      textGenerationModelSelection: { instanceId: "codex", model: "gpt-6.1-terra" },
      reviewGuideModelSelection: {
        instanceId: "codex",
        model: "gpt-6.1-sol",
        options: [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "serviceTier", value: "default" },
        ],
      },
      reviewGuidesEnabled: true,
      removeAgentCreditsOnMerge: true,
      sidebarAutoSettleOnMerge: false,
      snoozeLimitedThreads: true,
      defaultThreadEnvMode: "worktree",
      sidebarAutoSettleAfterDays: null,
      fastWorktreeCheckout: true,
      guestSharingEnabled: true,
      promptSuggestionsEnabled: true,
      offeredSourceControlProviders: {},
      enableAgentDeviceAccess: true,
      enableDeviceSupport: true,
      deviceOnboardingCompleted: false,
      deviceHosts: [],
      easDeviceHosts: [],
      simlockDeviceHosts: [],
      simlockDeviceHostsEnabled: false,
      projectSettingsFolded: false,
      providerInstances: {},
      sourceControlHosts: {},
      daxiang: { clientId: "", clientSecret: "" },
      worktreesDirectory: "",
    });
    const serverOverrides = {
      defaultAutoPull: false,
      defaultModelSelection: null,
      fallbackModelSelection: null,
      reviewGuideModelSelection: null,
      reviewGuidesEnabled: false,
      snoozeLimitedThreads: false,
      sidebarAutoSettleAfterDays: 7,
      fastWorktreeCheckout: false,
      guestSharingEnabled: false,
      promptSuggestionsEnabled: false,
      offeredSourceControlProviders: { gitlab: true },
    };
    expect(
      decodeServerSettings(encodeServerSettings(decodeServerSettings(serverOverrides))),
    ).toMatchObject(serverOverrides);
    expect(resolvePromptSuggestionPreference(DEFAULT_SERVER_SETTINGS, false)).toEqual({
      enabled: true,
      source: "native",
    });
    expect(
      resolvePromptSuggestionPreference(
        decodeServerSettings({ promptSuggestionsEnabled: false }),
        false,
      ),
    ).toEqual({
      enabled: false,
      source: "text-generation",
    });
  });
});

it("drops theme defaults from a client's settings patch", () => {
  expect(
    decodeClientServerSettingsPatch({
      newWorktreesStartFromOrigin: false,
      defaultTheme: "grove",
      defaultThemeSetAt: "2026-11-13T00:00:00.000Z",
      defaultAppearance: "dark",
      defaultAppearanceSetAt: "2026-11-13T00:00:00.000Z",
    }),
  ).toEqual({ newWorktreesStartFromOrigin: false });
});

describe("storage cleanup settings", () => {
  it("uses the configured cleanup defaults and preserves explicit opt-outs", () => {
    expect(decodeServerSettings({}).autoDeleteMergedBranches).toBe(true);
    expect(decodeServerSettings({}).newWorktreesMainBranchOnly).toBe(true);
    expect(decodeServerSettings({}).childWorktreesMainBranchOnly).toBe(false);
    expect(decodeServerSettings({}).worktreeSharedDependencies).toBe(true);
    expect(decodeServerSettings({}).remoteBranchDisplayDays).toBe(14);
    expect(decodeServerSettings({}).hideMergedRemoteBranches).toBe(true);
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: 1,
      worktreeSubagentSettledAfterDays: 1,
      worktreeOnMerge: true,
      worktreeOnDelete: true,
      worktreeUnchanged: true,
      worktreeKeepWhen: "tracked-changes",
      browserArtifactsAfterDays: 10,
      logsAfterDays: 10,
    });
    const overrides = {
      autoDeleteMergedBranches: false,
      worktreeSharedDependencies: false,
      remoteBranchDisplayDays: 21,
      storageCleanup: {
        worktreeSettledAfterDays: null,
        worktreeSubagentSettledAfterDays: null,
        worktreeOnMerge: false,
        worktreeOnDelete: false,
        worktreeUnchanged: false,
        browserArtifactsAfterDays: null,
        logsAfterDays: null,
      },
    };
    expect(
      decodeServerSettings(encodeServerSettings(decodeServerSettings(overrides))),
    ).toMatchObject(overrides);
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
    const branchPolicy = {
      autoDeleteMergedBranches: true,
      newWorktreesMainBranchOnly: false,
      worktreeSharedDependencies: false,
      remoteBranchDisplayDays: 0,
      hideMergedRemoteBranches: false,
    };
    expect(decodeServerSettingsPatch(branchPolicy)).toEqual(branchPolicy);
    for (const remoteBranchDisplayDays of [-1, 1.5]) {
      expect(() => decodeServerSettingsPatch({ remoteBranchDisplayDays })).toThrow();
    }
    expect(
      decodeServerSettings({ projectSettingsOverrides: { project: branchPolicy } })
        .projectSettingsOverrides[ProjectId.make("project")],
    ).toEqual(branchPolicy);
    expect(
      decodeServerSettingsPatch({
        worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } },
      }),
    ).toEqual({ worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } });
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: {
          project: { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } },
        },
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        projectSettingsOverrides: {
          project: {
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: null,
                worktreeOnMerge: false,
                worktreeOnDelete: false,
                worktreeUnchanged: false,
              },
            },
          },
        },
      }).projectSettingsOverrides[ProjectId.make("project")]?.worktreeCleanup,
    ).toMatchObject({
      mode: "custom",
      rules: { worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" },
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("virtual model fallback settings", () => {
  const binding = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-mini" };
  const decodeVirtualModel = (entry: Record<string, unknown>) =>
    decodeServerSettings({
      virtualModels: { textGenerationModelSelection: entry },
    }).virtualModels?.textGenerationModelSelection;

  it("decodes older virtual models without fallback settings", () => {
    expect(decodeVirtualModel({ binding })).toEqual({ binding });
  });

  it("accepts cooldown bounds and rejects fractional or out-of-range seconds", () => {
    expect(decodeVirtualModel({ binding, errorCooldownSeconds: 0 })?.errorCooldownSeconds).toBe(0);
    expect(
      decodeVirtualModel({ binding, errorCooldownSeconds: 86_400 })?.errorCooldownSeconds,
    ).toBe(86_400);
    for (const seconds of [-1, 86_401, 1.5]) {
      expect(() => decodeVirtualModel({ binding, errorCooldownSeconds: seconds })).toThrow();
    }
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });

  it("patches the field the server reads", () => {
    expect(
      idleCompactionPatch({ compactIdleThreads: false, idleCompaction: "onReturn" }, "off"),
    ).toEqual({
      idleCompaction: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: "onReturn" }, "off")).toEqual({
      compactIdleThreads: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: false }, "beforeCacheExpires")).toEqual({
      compactIdleThreads: true,
    });
  });

  it("preserves legacy remote idle compaction settings when idleCompaction is omitted on the wire", () => {
    const decodeFullWire = Schema.decodeUnknownSync(ServerSettingsFullWire);
    const cases = [
      {
        wire: { compactIdleThreads: false },
        expectedMode: "onReturn",
        expectedReadsModes: false,
        expectedPatch: { compactIdleThreads: true },
      },
      {
        wire: { compactIdleThreads: "off" },
        expectedMode: "off",
        expectedReadsModes: true,
        expectedPatch: { compactIdleThreads: "beforeCacheExpires" },
      },
      {
        wire: { compactIdleThreads: "onReturn" },
        expectedMode: "onReturn",
        expectedReadsModes: true,
        expectedPatch: { compactIdleThreads: "beforeCacheExpires" },
      },
    ] as const;

    for (const { wire, expectedMode, expectedReadsModes, expectedPatch } of cases) {
      const decoded = decodeFullWire(wire);
      expect(decoded.idleCompaction).toBeUndefined();
      expect(globalIdleCompaction(decoded)).toBe(expectedMode);
      expect(readsIdleCompactionModes(decoded)).toBe(expectedReadsModes);
      expect(idleCompactionPatch(decoded, "beforeCacheExpires")).toEqual(expectedPatch);
    }
  });
});

describe("ClientSettings notifications", () => {
  it("enables in-app notifications without enabling system notifications", () => {
    expect(decodeClientSettings({}).notificationMode).toBe("off");
    expect(decodeClientSettings({}).inAppNotificationsEnabled).toBe(true);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("inAppNotificationsEnabled");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationMode");
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });

  it.each(["grok", "fx", "kiro", "muse"])(
    "keeps the retired %s driver disabled even when explicitly enabled",
    (driver) => {
      expect(
        resolveProviderInstanceEnabled({
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          config: { enabled: true },
        }),
      ).toBe(false);
    },
  );
});

describe("ServerSettings worktree defaults", () => {
  it("defaults to worktree and keeps stored values and explicit inheritance", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBe("worktree");
    expect(decodeServerSettings({ defaultThreadEnvMode: "local" }).defaultThreadEnvMode).toBe(
      "local",
    );
    expect(decodeServerSettings({ defaultThreadEnvMode: null }).defaultThreadEnvMode).toBeNull();
    expect(decodeServerSettings({ defaultThreadEnvMode: "worktree" }).defaultThreadEnvMode).toBe(
      "worktree",
    );
    expect(
      decodeServerSettings({ defaultThreadEnvMode: "remote" }).defaultThreadEnvMode,
    ).toBeNull();
    expect(
      decodeServerSettingsPatch({ defaultThreadEnvMode: null }).defaultThreadEnvMode,
    ).toBeNull();
  });

  it("keeps an inherited thread env mode off the wire for older clients", () => {
    const encode = Schema.encodeSync(ServerSettings);
    expect(
      "defaultThreadEnvMode" in encode(decodeServerSettings({ defaultThreadEnvMode: null })),
    ).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });

  it.each(["grok", "fx", "kiro", "muse"])(
    "keeps retired %s driver disabled even when a project override enables it",
    (driver) => {
      const retiredId = ProviderInstanceId.make(driver);
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [retiredId]: { driver: ProviderDriverKind.make(driver), enabled: true },
        },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [retiredId]: { enabled: true } } },
        },
      };
      expect(resolveProjectProviderInstanceEnabled(settings, projectId, retiredId)).toBe(false);
    },
  );
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope for top-level scripts and nested workspace root setup scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    const decodeMutation = Schema.decodeUnknownSync(ProjectMutation);
    const script = {
      id: "setup",
      name: "Setup",
      command: "echo harmless",
      icon: "configure" as const,
      runOnWorktreeCreate: true,
    };
    const rootWithoutScript = {
      id: WorkspaceRootId.make("frontend"),
      alias: "frontend",
      sourcePath: "/work/frontend",
      description: "",
      defaultSelected: true,
      accessIntent: "write" as const,
    };
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation(
        decodeMutation({
          type: "project.create",
          commandId,
          projectId,
          title: "Group",
          workspaceRoot: "/work/frontend",
          workspaceConfig: {
            primaryRootId: "frontend",
            roots: [rootWithoutScript],
          },
        }),
      ),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
    expect(
      requiredScopesForProjectMutation(
        decodeMutation({
          type: "project.create",
          commandId,
          projectId,
          title: "Group",
          workspaceRoot: "/work/frontend",
          workspaceConfig: {
            primaryRootId: "frontend",
            roots: [{ ...rootWithoutScript, setupScript: script }],
          },
        }),
      ),
    ).toEqual(["orchestration:operate", "settings:write"]);
    expect(
      requiredScopesForProjectMutation(
        decodeMutation({
          type: "project.update",
          commandId,
          projectId,
          expectedWorkspaceVersion: 1,
          workspaceConfig: {
            primaryRootId: "frontend",
            roots: [{ ...rootWithoutScript, setupScript: script }],
          },
        }),
      ),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("device UI language", () => {
  it("defaults to Chinese and round trips a saved language", () => {
    expect(decodeClientSettings({}).uiLanguage).toBe("zh-CN");
    const stored = encodeClientSettings(decodeClientSettings({ uiLanguage: "zh-CN" }));
    expect(decodeClientSettings(stored).uiLanguage).toBe("zh-CN");
    expect(decodeClientSettingsPatch({ uiLanguage: "en" })).toEqual({ uiLanguage: "en" });
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("uiLanguage");
  });
  it("rejects unsupported locale values", () => {
    expect(() => decodeClientSettingsPatch({ uiLanguage: "invalid" })).toThrow();
  });
});

describe("native subagent defaults and profile routing", () => {
  it("decodes older settings and validates per-instance policy bounds", () => {
    expect(decodeServerSettings({}).nativeSubagentDefaults).toEqual({});
    expect(
      decodeServerSettings({ nativeSubagentDefaults: { codex: {} } }).nativeSubagentDefaults[
        ProviderInstanceId.make("codex")
      ],
    ).toEqual({ mode: "inherit" });
    for (const maxConcurrent of [0, 33, 1.5]) {
      expect(() =>
        decodeServerSettings({ nativeSubagentDefaults: { codex: { maxConcurrent } } }),
      ).toThrow();
    }
    expect(
      decodeServerSettingsPatch({ nativeSubagentDefaults: { codex: null } }).nativeSubagentDefaults,
    ).toEqual({ codex: null });
  });
  it("keeps old profiles valid and rejects duplicate explicit slugs case-insensitively", () => {
    const profile = {
      id: "one",
      name: "Reviewer",
      modelSelection: { instanceId: "codex", model: "example-model" },
    };
    expect(decodeServerSettings({ delegationProfiles: [profile] }).delegationProfiles[0]).toEqual(
      profile,
    );
    expect(() =>
      decodeServerSettings({
        delegationProfiles: [
          { ...profile, slug: "review" },
          { ...profile, id: "two", slug: "REVIEW" },
        ],
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        delegationProfiles: [
          { ...profile, capabilities: { mcpDelegate: false }, description: "Review code" },
        ],
      }).delegationProfiles[0]?.capabilities?.mcpDelegate,
    ).toBe(false);
  });
  it("defaults subagentDelegationMode to mcp and validates provider-scoped tiers", () => {
    expect(decodeServerSettings({}).subagentDelegationMode).toBe("mcp");
    expect(decodeServerSettings({ subagentDelegationMode: "native" }).subagentDelegationMode).toBe(
      "native",
    );
    expect(
      decodeServerSettingsPatch({ subagentDelegationMode: "mcp" }).subagentDelegationMode,
    ).toBe("mcp");
    const providerProfile = {
      id: "provider:antigravity",
      name: "Antigravity",
      providerInstanceId: "antigravity",
      capabilities: { mcpDelegate: true },
      tiers: [
        { id: "default", slug: "default", name: "Default" },
        {
          id: "frontend",
          slug: "frontend",
          name: "Frontend",
          description: "UI tasks",
          modelSelection: { instanceId: "antigravity", model: "gemini-flash" },
          prompt: "Focus on web UI.",
        },
      ],
    };
    expect(
      decodeServerSettings({ delegationProfiles: [providerProfile] }).delegationProfiles[0],
    ).toEqual(providerProfile);
    // Persisted profiles written before queued delegation removal still decode cleanly.
    expect(
      decodeServerSettings({
        delegationProfiles: [
          { ...providerProfile, capabilities: { queuedDelegate: false, mcpDelegate: true } },
        ],
      }).delegationProfiles[0],
    ).toEqual(providerProfile);
    expect(() =>
      decodeServerSettings({
        delegationProfiles: [
          providerProfile,
          { ...providerProfile, id: "provider:antigravity:dup" },
        ],
      }),
    ).toThrow();
    expect(() =>
      decodeServerSettings({
        delegationProfiles: [
          {
            ...providerProfile,
            tiers: [
              { id: "a", slug: "simple", name: "Simple" },
              { id: "b", slug: "SIMPLE", name: "Simple 2" },
            ],
          },
        ],
      }),
    ).toThrow();
  });

  it("decodes Bot entry placement, activity window, and WeChat toggle defaults", () => {
    const defaults = decodeServerSettings({});
    expect(defaults.botEnabled).toBe(true);
    expect(defaults.botIcon).toBe("paw");
    expect(defaults.botEntryPlacement).toBe(DEFAULT_BOT_ENTRY_PLACEMENT);
    expect(defaults.botActivityWindow).toBe(DEFAULT_BOT_ACTIVITY_WINDOW);
    expect(defaults.botWechatEnabled).toBe(false);
    expect(defaults.botGlobalSupervision).toBe(false);
    expect(defaults.botWatchdogSemanticInspection).toBe(true);
    expect(defaults.botAutoTriageNewIssues).toBe(true);
    expect(BOT_ENTRY_PLACEMENTS).toEqual(["sidebar_footer", "composer_top"]);
    expect(BOT_ACTIVITY_WINDOWS).toEqual(["1h", "6h", "24h", "7d", "all"]);
    expect(botActivityWindowDurationMs("24h")).toBe(86_400_000);
    expect(botActivityWindowDurationMs("all")).toBeNull();
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    expect(isBotActivityWithinWindow("2026-12-07T11:30:00.000Z", "1h", now)).toBe(true);
    expect(isBotActivityWithinWindow("2026-12-07T10:30:00.000Z", "1h", now)).toBe(false);
    expect(isBotActivityWithinWindow("2026-12-01T00:00:00.000Z", "all", now)).toBe(true);
  });

  it("defaults providerInstanceOrder to empty and authorizes order patches via providers:manage", () => {
    expect(decodeServerSettings({}).providerInstanceOrder).toEqual([]);
    const order = [ProviderInstanceId.make("claudeAgent"), ProviderInstanceId.make("codex")];
    expect(decodeServerSettingsPatch({ providerInstanceOrder: order })).toEqual({
      providerInstanceOrder: order,
    });
    expect(requiredScopesForServerSettingsPatch({ providerInstanceOrder: order })).toEqual([
      AuthProvidersManageScope,
    ]);
  });
});
