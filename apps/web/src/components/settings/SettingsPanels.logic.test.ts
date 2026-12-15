import { DEFAULT_UNIFIED_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import { translateUi } from "@t3tools/shared/uiLocale";
import { virtualModelReference } from "@t3tools/shared/virtualModels";
import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  defaultTextGenerationModelSelection,
  editAutoSettleDaysField,
  getChangedBrowserSettingLabels,
  getChangedUnifiedSettingLabels,
  hasChangedBackgroundActivitySettings,
  resolveManualAppUpdateAction,
  syncAutoSettleDaysField,
  textGenerationResetOnProviderDisable,
} from "./SettingsPanels.logic";
import { backgroundActivitySharedPolicySettings } from "./SettingsPanels.logic";

describe("background activity settings restore", () => {
  it("detects legacy interval values even when the structured setting is at its default", () => {
    expect(
      hasChangedBackgroundActivitySettings({
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: Duration.seconds(45),
        providerHealthRefreshInterval: DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
      }),
    ).toBe(true);
    expect(
      hasChangedBackgroundActivitySettings({
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
        providerHealthRefreshInterval: Duration.minutes(7),
      }),
    ).toBe(true);
    expect(hasChangedBackgroundActivitySettings(DEFAULT_UNIFIED_SETTINGS)).toBe(false);
  });

  it("preserves advanced overrides when the shared policy changes", () => {
    const automaticGitFetchInterval = Duration.seconds(42);
    expect(
      backgroundActivitySharedPolicySettings(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          backgroundActivity: {
            schemaVersion: 1,
            profile: "custom",
            baseProfile: "balanced",
            overrides: {
              automaticGitFetchInterval,
              pauseWhenOnBattery: true,
            },
          },
        },
        "performance",
      ),
    ).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        automaticGitFetchInterval,
        pauseWhenOnBattery: true,
      },
    });
  });

  it("materializes legacy advanced overrides before changing the shared policy", () => {
    const automaticGitFetchInterval = Duration.seconds(42);
    expect(
      backgroundActivitySharedPolicySettings(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          automaticGitFetchInterval,
        },
        "battery-saver",
      ),
    ).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "battery-saver",
      overrides: {
        automaticGitFetchInterval,
        providerHealthRefreshInterval: DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
      },
    });
  });
});

describe("getChangedBrowserSettingLabels", () => {
  it("counts a retained custom search URL so restore clears it", () => {
    expect(
      getChangedBrowserSettingLabels({
        ...DEFAULT_UNIFIED_SETTINGS,
        browserCustomSearchUrl: "https://search.example/?q=%s",
      }),
    ).toEqual(["Search engine"]);
  });
});

describe("getChangedUnifiedSettingLabels", () => {
  it("reports Bot details after changing its visible items or order", () => {
    const clean = getChangedUnifiedSettingLabels({
      settings: DEFAULT_UNIFIED_SETTINGS,
      theme: "system",
      followSystem: true,
      hasThemeHalves: false,
    });
    expect(clean).not.toContain("Bot details");

    const changedVisibility = getChangedUnifiedSettingLabels({
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        botDetailsItems: { lineage: false },
      },
      theme: "system",
      followSystem: true,
      hasThemeHalves: false,
    });
    expect(changedVisibility).toContain("Bot details");

    const changedOrder = getChangedUnifiedSettingLabels({
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        botDetailsOrder: ["tasks", "lineage", "supervisedThreads", "machineLoad"],
      },
      theme: "system",
      followSystem: true,
      hasThemeHalves: false,
    });
    expect(changedOrder).toContain("Bot details");
  });

  it("lists each changed setting once and translates fork setting labels", () => {
    const labels = getChangedUnifiedSettingLabels(
      {
        settings: {
          ...DEFAULT_UNIFIED_SETTINGS,
          glassOpacity: 0.5,
          sendShortcut: "mod-enter",
          sideThreadOpenTarget: "main",
          contextWindowMeterEnabled: !DEFAULT_UNIFIED_SETTINGS.contextWindowMeterEnabled,
          newWorktreesMainBranchOnly: !DEFAULT_UNIFIED_SETTINGS.newWorktreesMainBranchOnly,
          childWorktreesMainBranchOnly: !DEFAULT_UNIFIED_SETTINGS.childWorktreesMainBranchOnly,
          remoteBranchDisplayDays: DEFAULT_UNIFIED_SETTINGS.remoteBranchDisplayDays + 7,
          hideMergedRemoteBranches: !DEFAULT_UNIFIED_SETTINGS.hideMergedRemoteBranches,
          autoDeleteMergedBranches: !DEFAULT_UNIFIED_SETTINGS.autoDeleteMergedBranches,
        },
        theme: "system",
        followSystem: true,
        hasThemeHalves: false,
      },
      undefined,
      translateUi.bind(null, "zh-CN"),
    );

    expect(labels).toEqual([
      "Glass opacity",
      "Send shortcut",
      "Subagents and side chats",
      "上下文窗口指示器",
      "普通会话的工作树仅限 main/master",
      "子代理与侧边对话的工作树仅限 main/master",
      "远程分支展示天数",
      "隐藏已合并的远程分支",
      "自动清理已合并的分支和工作树",
    ]);
  });

  it("treats the built-in text generation virtual model reference as clean when virtualModels is present", () => {
    const virtualRef = virtualModelReference("textGenerationModelSelection");
    const labels = getChangedUnifiedSettingLabels({
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        virtualModels: {
          textGenerationModelSelection: {
            binding: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
          },
        },
        textGenerationModelSelection: virtualRef,
      },
      theme: "system",
      followSystem: true,
      hasThemeHalves: false,
    });

    expect(labels).not.toContain("Text generation model");
  });

  it("resets text generation to the virtual model reference when virtualModels is present", () => {
    const virtualRef = virtualModelReference("textGenerationModelSelection");
    const claude = ProviderInstanceId.make("claudeAgent");
    const withVirtual = {
      virtualModels: {
        textGenerationModelSelection: {
          binding: { instanceId: ProviderInstanceId.make("custom"), model: "fast-flash" },
        },
      },
      textGenerationModelSelection: { instanceId: claude, model: "claude-haiku-5-5" },
    };

    expect(defaultTextGenerationModelSelection(withVirtual)).toEqual(virtualRef);
    expect(defaultTextGenerationModelSelection({ virtualModels: null })).toEqual(
      DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
    );
    expect(
      textGenerationResetOnProviderDisable({
        settings: withVirtual,
        resolvedInstanceId: claude,
        disabledInstanceId: claude,
      }),
    ).toEqual(virtualRef);
    expect(
      textGenerationResetOnProviderDisable({
        settings: { ...withVirtual, textGenerationModelSelection: virtualRef },
        resolvedInstanceId: claude,
        disabledInstanceId: claude,
      }),
    ).toBeUndefined();
    expect(
      textGenerationResetOnProviderDisable({
        settings: {
          virtualModels: null,
          textGenerationModelSelection: { instanceId: claude, model: "claude-haiku-5-5" },
        },
        resolvedInstanceId: claude,
        disabledInstanceId: claude,
      }),
    ).toEqual(DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection);
  });
});

describe("resolveManualAppUpdateAction", () => {
  const repositoryUrl = "https://github.com/uiliugang/t3code/releases";

  it("offers a stable DMG to a stable build when a newer stable release exists", () => {
    expect(
      resolveManualAppUpdateAction({
        appVersion: "0.2.7",
        channel: "latest",
        releaseVersion: "0.2.8",
        macArm64: true,
        repositoryUrl,
      }),
    ).toEqual({
      offerDownload: true,
      downloadUrl: `${repositoryUrl}/download/v0.2.8/T3-Code-0.2.8-arm64.dmg`,
    });
  });

  it("offers the nightly DMG when a stable build switches to the nightly channel", () => {
    expect(
      resolveManualAppUpdateAction({
        appVersion: "0.2.7",
        channel: "nightly",
        releaseVersion: "0.2.8-nightly.20261215.12",
        macArm64: true,
        repositoryUrl,
      }),
    ).toEqual({
      offerDownload: true,
      downloadUrl: `${repositoryUrl}/download/v0.2.8-nightly.20261215.12/T3-Code-0.2.8-nightly.20261215.12-arm64.dmg`,
    });
  });

  it("offers the stable DMG to a nightly build that switches back even when stable is older", () => {
    expect(
      resolveManualAppUpdateAction({
        appVersion: "0.2.8-nightly.20261215.12",
        channel: "latest",
        releaseVersion: "0.2.7",
        macArm64: true,
        repositoryUrl,
      }),
    ).toEqual({
      offerDownload: true,
      downloadUrl: `${repositoryUrl}/download/v0.2.7/T3-Code-0.2.7-arm64.dmg`,
    });
  });

  it("builds non-DMG links strictly from the provided repository URL", () => {
    const customRepositoryUrl = "https://github.com/custom-org/t3code/releases";
    expect(
      resolveManualAppUpdateAction({
        appVersion: "0.2.7",
        channel: "nightly",
        releaseVersion: "0.2.8-nightly.20261215.12",
        macArm64: false,
        repositoryUrl: customRepositoryUrl,
      }),
    ).toEqual({
      offerDownload: true,
      downloadUrl: `${customRepositoryUrl}/tag/v0.2.8-nightly.20261215.12`,
    });
    expect(
      resolveManualAppUpdateAction({
        appVersion: "0.2.8-nightly.20261215.12",
        channel: "nightly",
        releaseVersion: "0.2.8-nightly.20261215.12",
        macArm64: true,
        repositoryUrl: customRepositoryUrl,
      }),
    ).toEqual({
      offerDownload: false,
      downloadUrl: `${customRepositoryUrl}/tag/v0.2.8-nightly.20261215.12`,
    });
  });

  it("falls back to the nightly releases page when no nightly has been published yet", () => {
    expect(
      resolveManualAppUpdateAction({
        appVersion: "0.2.7",
        channel: "nightly",
        releaseVersion: undefined,
        macArm64: true,
        repositoryUrl,
      }),
    ).toEqual({
      offerDownload: false,
      downloadUrl: repositoryUrl,
    });
  });
});

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});
