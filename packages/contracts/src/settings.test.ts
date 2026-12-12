import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  shouldRecommendDatabaseCompaction,
  type DatabaseStorageStatus,
  ClientSettingsSchema,
  StoredClientSettingsSchema,
  usageLimitRecoveryChoice,
  usageLimitRecoveryPatch,
  providerUpdatesChoice,
  providerUpdatesPatch,
  ClientSettingsPatch,
  ClientServerSettingsPatch,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveIdleCompaction,
  isProviderInstanceBackgroundAllowed,
  resolveProviderInstanceAllowBackground,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveSidebarGrouping,
  offersSidebarMachineGrouping,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeStoredClientSettings = Schema.decodeSync(StoredClientSettingsSchema);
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
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);

it("round trips fresh Auto in the partial text generation model patch", () => {
  const auto = {
    instanceId: ProviderInstanceId.make("remote"),
    model: "placeholder",
    quotaAwareAuto: true,
  };
  const patch = { textGenerationModelSelection: auto };
  expect(decodeServerSettingsPatch(encodeServerSettingsPatch(patch))).toEqual(patch);
});

it("opens picks saved by the retired Auto on Auto and keeps background models on their account", () => {
  const ranOn = { instanceId: ProviderInstanceId.make("codex_work"), model: "gpt-5" };
  const saved = { ...ranOn, autoAccount: true };
  const settings = decodeServerSettings({
    defaultModelSelection: saved,
    scheduledTaskModelSelection: saved,
    delegatedTaskModelSelections: { implementation: saved },
    fallbackModelSelection: saved,
    textGenerationModelSelection: saved,
    sourceControlWriterModelSelection: saved,
    reviewGuideModelSelection: saved,
  });
  const auto = { ...ranOn, quotaAwareAuto: true };
  expect(settings.defaultModelSelection).toEqual(auto);
  expect(settings.scheduledTaskModelSelection).toEqual(auto);
  expect(settings.delegatedTaskModelSelections.implementation).toEqual(auto);
  expect(settings.fallbackModelSelection).toEqual(ranOn);
  expect(settings.textGenerationModelSelection).toEqual(ranOn);
  expect(settings.sourceControlWriterModelSelection).toEqual(ranOn);
  expect(settings.reviewGuideModelSelection).toEqual(ranOn);
});
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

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
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
      toolOutputAfterDays: 7,
    });
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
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

describe("usage reset redemption settings", () => {
  it("starts off with a 48 hour wait, and drops the per-account list it replaced", () => {
    const decoded = decodeServerSettings({ autoUseResetCredits: ["claudeAgent"] });
    expect(decoded).not.toHaveProperty("autoUseResetCredits");
    expect([decoded.redeemUsageResets, decoded.maxPlanResetWaitHours]).toEqual([false, 48]);
  });

  it("refuses a wait longer than a week", () => {
    expect(() => decodeServerSettingsPatch({ maxPlanResetWaitHours: 169 })).toThrow();
  });
});

describe("ClientSettings terminal close confirmation", () => {
  it("keeps confirmation enabled for settings without a saved preference", () => {
    expect(decodeClientSettings({}).confirmTerminalClose).toBe(true);
  });
});

describe("ServerSettings usage price overrides", () => {
  const prices = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };

  it("rejects empty model IDs and incomplete input/output pricing", () => {
    for (const usagePriceOverrides of [
      { " ": prices },
      { "example-model": { inputCostPerMillionTokens: 2 } },
      { "example-model": { outputCostPerMillionTokens: 8 } },
    ]) {
      expect(() => decodeServerSettingsPatch({ usagePriceOverrides })).toThrow();
    }
  });

  it("ignores an invalid model filter without dropping the other settings", () => {
    const valid = { include: [{ provider: "newer-provider", model: "orbit-1" }] };
    expect(decodeServerSettings({ usageModelFilter: valid }).usageModelFilter).toEqual(valid);
    const settings = decodeServerSettings({
      usageModelFilter: { exclude: [{ model: "" }] },
      usageModelAliases: { "drift-9": "orbit-1" },
    });
    expect(settings.usageModelFilter).toBeUndefined();
    expect(settings.usageModelAliases).toEqual({ "drift-9": "orbit-1" });
  });
});

it("drops a hand-edited non-string hidden tag and keeps the rest of the settings", () => {
  const settings = decodeServerSettings({
    hiddenThreadTags: ["private", 123],
    hideTaggedThreads: true,
  });
  expect(settings.hiddenThreadTags).toEqual(["private"]);
  expect(settings.hideTaggedThreads).toBe(true);
});

describe("ServerSettings secret providers", () => {
  const onePassword = (account: string) => ({
    kind: "one_password",
    label: "Personal",
    config: { account },
  });

  it("keeps an unknown kind or a longer label from invalidating the rest of the settings", () => {
    const openbao = { kind: "openbao", label: "V".repeat(65), config: { address: "https://x" } };
    const decoded = decodeServerSettings({
      worktreesDirectory: "/work",
      secretProviders: { vault: openbao, personal: onePassword("my.1password.com") },
    });
    expect(decoded.worktreesDirectory).toBe("/work");
    expect(encodeServerSettings(decoded).secretProviders).toEqual({
      vault: openbao,
      personal: onePassword("my.1password.com"),
    });
  });

  it("accepts slug ids and null removals but no id that is not a slug", () => {
    expect(
      decodeServerSettingsPatch({
        secretProviders: { "1password": onePassword("my.1password.com"), work: null },
      }).secretProviders,
    ).toEqual({ "1password": onePassword("my.1password.com"), work: null });
    for (const id of ["", "My Vault", "a/b", "-vault"]) {
      expect(() =>
        decodeServerSettingsPatch({ secretProviders: { [id]: onePassword("my.1password.com") } }),
      ).toThrow();
    }
    expect(() =>
      decodeServerSettingsPatch({
        secretProviders: { work: { ...onePassword("my.1password.com"), label: "V".repeat(65) } },
      }),
    ).toThrow();
  });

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

describe("Claude API credit settings", () => {
  it("defaults to a plan and accepts only nonnegative grants", () => {
    expect(decodeClaudeSettings({})).toMatchObject({
      billingKind: "plan",
      apiKey: "",
      linkedPlanInstanceId: "",
      apiCreditGrantUsd: 0,
      apiCreditCycleEnd: "",
    });
    expect(
      decodeClaudeSettings({
        billingKind: "payPerUse",
        linkedPlanInstanceId: "claude_plan",
        apiCreditGrantUsd: 25.5,
        apiCreditCycleEnd: "2026-12-01T00:00:00Z",
      }).apiCreditGrantUsd,
    ).toBe(25.5);
    expect(() => decodeClaudeSettings({ apiCreditGrantUsd: -1 })).toThrow();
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

  it("reads the mode from the legacy switch, in either form servers saved it", () => {
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: true }))).toBe(
      "beforeCacheExpires",
    );
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: "off" }))).toBe("off");
    expect(globalIdleCompaction(decodeServerSettings({}))).toBe("onReturn");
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
});

describe("ClientSettings notifications", () => {
  it("requires opt-in when existing settings omit notification preferences", () => {
    expect(decodeClientSettings({}).notificationMode).toBe("off");
    expect(decodeClientSettings({}).inAppNotificationsEnabled).toBe(false);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("inAppNotificationsEnabled");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationMode");
  });

  it("keeps per-event sounds off by default and rejects a volume above 1", () => {
    expect(decodeClientSettings({}).notificationSounds).toEqual({
      perEvent: false,
      done: { enabled: true, volume: 0.8 },
      needsYou: { enabled: true, volume: 0.8 },
      failed: { enabled: true, volume: 0.8 },
    });
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationSounds");
    expect(() =>
      decodeClientSettings({
        notificationSounds: { done: { volume: 1.5 } },
      }),
    ).toThrow();
  });
});

describe("ClientSettings density and accent", () => {
  it("defaults to comfortable density and the theme's own accent", () => {
    const settings = decodeClientSettings({});

    expect(settings.interfaceDensity).toBe("comfortable");
    expect(settings.accentColor).toBe("theme");
  });

  it("accepts a compact density and a palette accent", () => {
    const patch = decodeClientSettingsPatch({ interfaceDensity: "compact", accentColor: "teal" });

    expect(patch).toEqual({ interfaceDensity: "compact", accentColor: "teal" });
  });

  it.each([
    ["interfaceDensity", "cozy"],
    ["accentColor", "#ff0000"],
  ])("rejects an unknown %s value", (key, value) => {
    expect(() => decodeClientSettings({ [key]: value })).toThrow();
  });
});

describe("ClientSettings fleet strip", () => {
  it("defaults sidebarFleetStripEnabled to false and accepts patches", () => {
    expect(decodeClientSettings({}).sidebarFleetStripEnabled).toBe(false);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("sidebarFleetStripEnabled");
    expect(decodeClientSettingsPatch({ sidebarFleetStripEnabled: true })).toEqual({
      sidebarFleetStripEnabled: true,
    });
  });
});

describe("ClientSettings removed keys", () => {
  it("decodes stored settings that still carry removed keys and drops them", () => {
    const settings = decodeStoredClientSettings({
      sidebarManualStepsEnabled: false,
      threadDetailsUsageEnabled: true,
    } as never);

    expect(settings).not.toHaveProperty("sidebarManualStepsEnabled");
    expect(settings).not.toHaveProperty("threadDetailsUsageEnabled");
    expect(encodeClientSettings(settings)).not.toHaveProperty("sidebarManualStepsEnabled");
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

describe("motion level", () => {
  it.each([
    [{}, "calm"],
    [{ panelAnimationDurationMs: 0 }, "off"],
    [{ panelAnimationDurationMs: 25 }, "calm"],
    [{ panelAnimationDurationMs: 200 }, "calm"],
    [{ panelAnimationDurationMs: 225 }, "expressive"],
    [{ panelAnimationDurationMs: 400 }, "expressive"],
    [{ panelAnimationDurationMs: 0, motionLevel: "expressive" }, "expressive"],
  ] as const)("reads stored %j as %s", (stored, motionLevel) => {
    const migrated = decodeStoredClientSettings(stored);
    expect(migrated.motionLevel).toBe(motionLevel);
    expect(migrated).not.toHaveProperty("panelAnimationDurationMs");
    expect(decodeStoredClientSettings(migrated)).toEqual(migrated);
  });
});

describe("resolveSidebarGrouping", () => {
  it.each([
    [{}, { project: false, machine: false }],
    [{ boringSidebarEnabled: true }, { project: true, machine: false }],
    [{ legacySidebarEnabled: true }, { project: true, machine: false }],
    [
      { boringSidebarEnabled: true, sidebarGroupBy: "none" },
      { project: false, machine: false },
    ],
    [
      { legacySidebarEnabled: true, sidebarGroupBy: "machine" },
      { project: false, machine: true },
    ],
    [
      { sidebarGroupBy: "machine", sidebarGroupByProject: true },
      { project: true, machine: true },
    ],
    [
      { sidebarGroupBy: "project", sidebarGroupByMachine: true, sidebarGroupByProject: false },
      { project: false, machine: true },
    ],
  ] as const)("reads %j as %j", (stored, grouping) => {
    const migrated = decodeStoredClientSettings(stored);
    expect(resolveSidebarGrouping(migrated)).toEqual(grouping);
    expect(migrated).not.toHaveProperty("sidebarGroupBy");
    expect(migrated).not.toHaveProperty("legacySidebarEnabled");
    expect(decodeStoredClientSettings(migrated)).toEqual(migrated);
  });

  it.each([
    [1, false, false],
    [1, true, true],
    [2, false, true],
  ] as const)(
    "with %i machine(s) and machine grouping %s, offers machine grouping: %s",
    (count, machine, offered) => {
      expect(offersSidebarMachineGrouping(count, { project: false, machine })).toBe(offered);
    },
  );
});

describe("consolidated settings choices", () => {
  it.each(["off", "resume", "switch-and-resume"] as const)(
    "round trips usage-limit recovery %s",
    (choice) => {
      expect(usageLimitRecoveryChoice(usageLimitRecoveryPatch(choice))).toBe(choice);
      for (const snoozeLimitedThreads of [false, true]) {
        const stored = {
          snoozeLimitedThreads,
          autoResumeLimitedThreads: false,
          failoverLimitedThreads: true,
        };
        const updated = { ...stored, ...usageLimitRecoveryPatch(choice) };
        expect(updated.snoozeLimitedThreads).toBe(snoozeLimitedThreads);
        expect(usageLimitRecoveryChoice(updated)).toBe(choice);
      }
    },
  );

  it.each([
    [false, true, "switch-and-resume"],
    [true, true, "switch-and-resume"],
    [true, false, "resume"],
  ] as const)("preserves snooze %s and failover %s while resuming", (snooze, failover, choice) => {
    expect(
      usageLimitRecoveryChoice({
        snoozeLimitedThreads: snooze,
        autoResumeLimitedThreads: true,
        failoverLimitedThreads: failover,
      }),
    ).toBe(choice);
  });

  it.each([false, true])("shows failover without resume as custom (%s)", (snooze) => {
    expect(
      usageLimitRecoveryChoice({
        snoozeLimitedThreads: snooze,
        autoResumeLimitedThreads: false,
        failoverLimitedThreads: true,
      }),
    ).toBe("custom");
  });

  it.each(["off", "notify", "automatic"] as const)("round trips provider updates %s", (choice) => {
    const patch = providerUpdatesPatch(choice);
    expect(providerUpdatesChoice(patch)).toBe(choice);
    expect(patch.autoUpdateProviders && !patch.enableProviderUpdateChecks).toBe(false);
  });

  it("shows old automatic-without-checks settings truthfully without mutating them", () => {
    const stored = { enableProviderUpdateChecks: false, autoUpdateProviders: true };
    expect(providerUpdatesChoice(stored)).toBe("custom");
    expect(stored).toEqual({ enableProviderUpdateChecks: false, autoUpdateProviders: true });
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const grok = ProviderDriverKind.make("grok");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: grok, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: {} })).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: grok, config: { enabled: true } })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults the thread env mode to inherit and keeps stored values", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBeNull();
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
    expect("defaultThreadEnvMode" in encode(decodeServerSettings({}))).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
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

describe("ServerSettings environment icon", () => {
  it("decodes a kind from a newer server as null instead of failing the snapshot", () => {
    expect(decodeServerSettings({ environmentIcon: "toaster" }).environmentIcon).toBeNull();
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

// `deviceHosts` as it was decoded before Expo hosts existed: an SSH host needs a target.
const decodeOlderDeviceHostSettings = Schema.decodeUnknownSync(
  Schema.Struct({
    deviceHosts: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String })),
  }),
);

it("keeps Expo hosts out of the SSH host list servers and clients before Expo hosts decode", () => {
  const settings = decodeDeviceHostSettings({
    deviceHosts: [{ id: "mini", label: "Mac mini", target: "user@mini" }],
    easDeviceHosts: [{ kind: "eas", id: "eas", label: "Expo Simulators" }],
  });
  const wire = encodeServerSettings(settings);
  expect(decodeOlderDeviceHostSettings(wire).deviceHosts).toEqual([
    { id: "mini", target: "user@mini" },
  ]);
  expect(settings.easDeviceHosts.map((host) => host.id)).toEqual(["eas"]);
});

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
});

describe("resolveProviderInstanceAllowBackground", () => {
  const reservedId = ProviderInstanceId.make("codex_interactive");
  const defaultId = ProviderInstanceId.make("codex_default");

  it("defaults omitted allowBackground to true and preserves allowBackground: false across persistence", () => {
    const decoded = decodeServerSettings({
      providerInstances: {
        [reservedId]: { driver: "codex", allowBackground: false },
        [defaultId]: { driver: "codex" },
      },
    });
    expect(resolveProviderInstanceAllowBackground(decoded.providerInstances[defaultId])).toBe(true);
    expect(resolveProviderInstanceAllowBackground(decoded.providerInstances[reservedId])).toBe(
      false,
    );
    expect(isProviderInstanceBackgroundAllowed(decoded, defaultId)).toBe(true);
    expect(isProviderInstanceBackgroundAllowed(decoded, reservedId)).toBe(false);
    expect(
      isProviderInstanceBackgroundAllowed(decoded, ProviderInstanceId.make("unconfigured")),
    ).toBe(true);

    const wire = encodeServerSettings(decoded);
    expect(decodeServerSettings(wire).providerInstances[reservedId]?.allowBackground).toBe(false);
    expect(
      decodeServerSettings(wire).providerInstances[defaultId]?.allowBackground,
    ).toBeUndefined();
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("requiredScopesForServerSettingsPatch", () => {
  it("needs host execution authority to set the parking handoff command, not to clear it", () => {
    expect(
      requiredScopesForServerSettingsPatch({ sidebarAutoParkHandoffCommand: "./handoff.sh" }),
    ).toEqual(["settings:write", "orchestration:operate"]);
    expect(requiredScopesForServerSettingsPatch({ sidebarAutoParkHandoffCommand: null })).toEqual([
      "settings:write",
    ]);
  });
});

describe("voice settings", () => {
  it("does not import voice consent from ordinary device preferences", () => {
    const imported = {
      voiceTranscriptionEnvironmentId: "env-1",
      voiceTranscriptionDestination: { kind: "environment", environmentId: "env-1" },
      speechPostProcessingEnabled: true,
    };
    expect(decodeClientSettings({}).speechSilenceFiltering).toBe(true);
    expect(decodeClientSettings({}).speechStreaming).toBe(true);
    expect(decodeClientSettings({ speechStreaming: false }).speechStreaming).toBe(false);
    expect(decodeClientSettingsPatch({ speechStreaming: false })).toEqual({
      speechStreaming: false,
    });
    expect(decodeClientSettingsPatch({ speechSilenceFiltering: false })).toEqual({
      speechSilenceFiltering: false,
    });
    for (const key of Object.keys(imported)) {
      expect(decodeClientSettings(imported)).not.toHaveProperty(key);
      expect(decodeClientSettingsPatch(imported)).not.toHaveProperty(key);
    }
  });

  it("keeps the correction cue personal and project vocabulary on the environment", () => {
    expect(decodeClientSettings({}).speechCorrectionWord).toBe("");
    expect(() => decodeClientSettingsPatch({ speechCorrectionWord: "x".repeat(51) })).toThrow();
    expect(DEFAULT_SERVER_SETTINGS.speechProjectCustomWords).toEqual([]);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("speechProjectCustomWords");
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

describe("shouldRecommendDatabaseCompaction", () => {
  const GiB = 1024 ** 3;
  const status = (patch: Partial<DatabaseStorageStatus>): DatabaseStorageStatus => ({
    databaseBytes: 10 * GiB,
    reclaimableBytes: 0,
    fragmentedBytes: 0,
    incrementalVacuumEnabled: true,
    compactCommand: "t3 doctor",
    dailyGrowthBytes: null,
    ...patch,
  });

  it("suggests t3 doctor for fragmented space, which only an offline VACUUM returns", () => {
    expect(shouldRecommendDatabaseCompaction(status({ fragmentedBytes: 2 * GiB }))).toBe(true);
  });

  it("leaves free pages to the online reclaim once incremental vacuum is on", () => {
    expect(shouldRecommendDatabaseCompaction(status({ reclaimableBytes: 2 * GiB }))).toBe(false);
    expect(
      shouldRecommendDatabaseCompaction(
        status({ reclaimableBytes: 2 * GiB, incrementalVacuumEnabled: false }),
      ),
    ).toBe(true);
  });
});

describe("runLoopGuard settings", () => {
  it("defaults interactive limits well above automated roles", () => {
    const decoded = decodeServerSettings({});
    expect(decoded.runLoopGuard).toEqual({
      enabled: true,
      thrashBreakerEnabled: true,
      identicalErrorThreshold: 3,
      limits: {
        interactive: { maxTurns: 100, maxToolCalls: 10_000 },
        scheduled: { maxTurns: 20, maxToolCalls: 150 },
        maintenance: { maxTurns: 5, maxToolCalls: 25 },
        delegated: { maxTurns: 25, maxToolCalls: 200 },
      },
    });
    expect(DEFAULT_SERVER_SETTINGS.runLoopGuard).toEqual(decoded.runLoopGuard);
  });

  it("accepts nested partial patches and validates threshold and cap bounds", () => {
    const patch = {
      runLoopGuard: {
        identicalErrorThreshold: 4,
        limits: { scheduled: { maxToolCalls: 40 } },
      },
    };
    expect(decodeServerSettingsPatch(patch)).toEqual(patch);
    expect(() =>
      decodeServerSettingsPatch({ runLoopGuard: { identicalErrorThreshold: 1 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ runLoopGuard: { limits: { scheduled: { maxTurns: 0 } } } }),
    ).toThrow();
  });
});

it("nests child chats by default and preserves a saved opt-out", () => {
  expect(decodeClientSettings({}).sidebarNestChildChats).toBe(true);
  expect(decodeClientSettings({ sidebarNestChildChats: false }).sidebarNestChildChats).toBe(false);
  expect(decodeClientSettingsPatch({})).not.toHaveProperty("sidebarNestChildChats");
});
