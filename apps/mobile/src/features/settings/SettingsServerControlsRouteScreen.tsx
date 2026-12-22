import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import { AuthSettingsWriteScope, codexMcpToolApprovalKey } from "@t3tools/contracts";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import {
  DEFAULT_SERVER_SETTINGS,
  effectiveBotName,
  resolvePromptSuggestionPreference,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadEnvMode,
  type WorktreeSubmodules,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  RUNTIME_MODE_CHOICES,
  withManagedRuntimeModeLimits,
} from "../threads/thread-settings-options";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { BranchNamingSettings } from "./components/BranchNamingSettings";
import { DatabaseStorageNotice } from "./components/DatabaseStorageNotice";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SourceControlProvidersSection } from "./components/SourceControlProvidersSection";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useSettingsWriter } from "./useSettingsWriter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { AutoSettleSettingsRows } from "./ThreadSettingsSections";
import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
  supportsSharedSettingsSync,
} from "@t3tools/client-runtime/state/shared-settings";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { mergedWorktreeCleanupState } from "@t3tools/shared/projectSettings";
import { ManagedWorktreesSection } from "./ManagedWorktreesSection";
import { SourceControlToolsSection } from "./components/SourceControlToolsSection";
import { botSymbolName } from "../bot/bot.logic";

function RemoteBranchDisplayDaysField(props: {
  value: number | null;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const t = useUiTranslation();
  const draft = useRef<{ text: string; over: number | null } | null>(null);
  const save = useEffectEvent(() => {
    const edit = draft.current;
    draft.current = null;
    if (edit === null || edit.over !== props.value) return;
    const text = edit.text.trim();
    const value = Number(text);
    if (text !== "" && Number.isSafeInteger(value) && value >= 0 && value !== props.value)
      props.onChange(value);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent settings edit when Android Back unmounts the field without ending editing
  useEffect(() => () => save(), []);
  return (
    <AppTextInput
      key={props.value}
      accessibilityLabel={t("Remote branch display days")}
      keyboardType="number-pad"
      defaultValue={props.value === null ? "" : String(props.value)}
      placeholder={
        props.value === null ? t("Mixed") : String(DEFAULT_SERVER_SETTINGS.remoteBranchDisplayDays)
      }
      editable={!props.disabled}
      className="min-h-10 w-24 rounded-xl border border-border px-3 py-2 text-right text-base text-foreground"
      onChangeText={(text) => {
        draft.current = { text, over: props.value };
      }}
      onEndEditing={() => save()}
    />
  );
}

type SettingsPage = "threads" | "source-control" | "worktrees" | "maintenance";

const PAGE_TITLES: Record<SettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Threads`,
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

const PAGE_PROJECT_KEYS: Record<SettingsPage, readonly ProjectScopedServerSettingKey[]> = {
  threads: [
    "defaultThreadEnvMode",
    "defaultRuntimeMode",
    "responseStreamingMode",
    "enableAgentBrowserAccess",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
  ],
  "source-control": ["defaultAutoPull", "removeAgentCreditsOnMerge"],
  worktrees: [
    "worktreeCleanup",
    "newWorktreesStartFromOrigin",
    "newWorktreesMainBranchOnly",
    "childWorktreesMainBranchOnly",
    "remoteBranchDisplayDays",
    "hideMergedRemoteBranches",
    "autoDeleteMergedBranches",
    "worktreeSubmodules",
    "worktreeSharedDependencies",
    "branchNamingMode",
    "branchNamePrefix",
    "branchNameInstructions",
  ],
  maintenance: ["continueThreadsAfterServerUpdate"],
};

const SUBMODULE_CHOICES: ReadonlyArray<{
  readonly mode: WorktreeSubmodules | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or initialize recursively."),
  },
  {
    mode: "recursive",
    label: msg({ context: "initialize submodules recursively" })`Recursive`,
    description: msg("Initialize nested submodules too."),
  },
  {
    mode: "top-level",
    label: msg("Top level only"),
    description: msg("Skip submodules declared inside other submodules."),
  },
  {
    mode: "none",
    label: msg({ context: "do not initialize submodules" })`Skip`,
    description: msg("Leave submodules empty for a setup script."),
  },
];

const WORKSPACE_CHOICES: ReadonlyArray<{
  readonly mode: ThreadEnvMode | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or the current checkout."),
  },
  {
    mode: "local",
    label: msg("Current checkout"),
    description: msg("Start new threads in the existing workspace."),
  },
  {
    mode: "worktree",
    label: msg("New worktree"),
    description: msg("Give each new thread a separate checkout."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<{
  readonly mode: ResponseStreamingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "turn",
    label: msg("After the turn"),
    description: msg("Show the answer when the agent finishes."),
  },
  {
    mode: "paragraph",
    label: msg("Finished paragraphs"),
    description: msg("Show each paragraph or code block as it completes."),
  },
];

// Only servers with thread auto-settlement store these, so other targets get the rest of a patch.
const AUTO_SETTLE_SETTING_KEYS: ReadonlySet<string> = new Set([
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
]);

function planServerSettingsWrites(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  patch: ServerSettingsPatch,
) {
  const autoSettleSplit =
    "sidebarAutoSettleOnMerge" in patch ||
    "sidebarAutoSettleAfterDays" in patch ||
    "autoResumeLimitedThreads" in patch ||
    "snoozeLimitedThreads" in patch;
  const promptSplit =
    patch.promptSuggestionPreference !== undefined && patch.promptSuggestionsEnabled !== undefined;
  if (!autoSettleSplit && !promptSplit) {
    return planMobileScopedSettingsPatch(targets, projectSelected, patch);
  }
  return targets.flatMap((target) => {
    const filtered = Object.fromEntries(
      Object.entries(patch).filter(([key]) => {
        if (AUTO_SETTLE_SETTING_KEYS.has(key) && !supportsSharedSettingsSync(target.environment)) {
          return false;
        }
        if (
          promptSplit &&
          key === "promptSuggestionsEnabled" &&
          target.environment.serverConfig.promptSuggestionSettings === true
        ) {
          return false;
        }
        if (
          promptSplit &&
          key === "promptSuggestionPreference" &&
          target.environment.serverConfig.promptSuggestionSettings !== true
        ) {
          return false;
        }
        return true;
      }),
    ) as ServerSettingsPatch;
    return Object.keys(filtered).length > 0
      ? planMobileScopedSettingsPatch([target], projectSelected, filtered)
      : [];
  });
}

export function SettingsThreadsRouteScreen() {
  return <ServerSettingsDetail page="threads" />;
}

export function SettingsEnvironmentSourceControlRouteScreen() {
  return <ServerSettingsDetail page="source-control" />;
}

export function SettingsWorktreesRouteScreen() {
  return <ServerSettingsDetail page="worktrees" />;
}

export function SettingsEnvironmentMaintenanceRouteScreen() {
  return <ServerSettingsDetail page="maintenance" />;
}

function ServerSettingsDetail(props: { readonly page: SettingsPage }) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { selectedTargets, scopeConfigPending, projectGroups, selectedProjectKey } =
    useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  const [pendingWrites, setPendingWrites] = useState(0);
  const writeInFlight = useRef(false);
  // Closing views can save after controls disable; queue those patches behind the pending write.
  const queuedPatch = useRef<{ key: string; patch: ServerSettingsPatch } | null>(null);
  const targetsKey = targets
    .map((target) => `${target.environment.environmentId}:${target.projectId}`)
    .join(",");
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget[] | null
  >(null);
  const canWriteSettings =
    targets.length > 0 &&
    targets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const displayTargets = pendingWrites > 0 && pendingTargets !== null ? pendingTargets : targets;
  const hasConnectedSelection = targets.length > 0;
  const reference = displayTargets[0] ?? null;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const preferencesReady = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const showPredictedMessages =
    preferencesReady && preferences.value.showPredictedMessages === true;
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(displayTargets, key);
  const mergedCleanup = reference === null ? null : mergedWorktreeCleanupState(reference.settings);
  const mergedCleanupMixed =
    mergedCleanup === null ||
    mergedCleanup.mixed ||
    displayTargets.some((target) => {
      const state = mergedWorktreeCleanupState(target.settings);
      return state.mixed || state.checked !== mergedCleanup.checked;
    });
  const mergedCleanupSupported = displayTargets.every(
    ({ environment }) =>
      environment.serverConfig.environment.capabilities.storageCleanup === true &&
      (!projectSelected ||
        environment.serverConfig.environment.capabilities.projectWorktreeCleanup === true),
  );
  // `uniform` folds a real null into "mixed"; nullable keys need the distinction.
  const isMixed = (key: keyof ServerSettings) =>
    reference === null ||
    displayTargets.some((entry) => entry.settings[key] !== reference.settings[key]);
  const writeSettings = useSettingsWriter();
  const refreshTools = useAtomCommand(sourceControlEnvironment.refreshTools, {
    reportFailure: false,
  });
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    props.page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
  const write = (patch: ServerSettingsPatch, onSaved?: () => void) => {
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      queuedPatch.current = {
        key: targetsKey,
        patch: queued?.key === targetsKey ? { ...queued.patch, ...patch } : patch,
      };
      return;
    }
    if (
      !hasConnectedSelection ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planServerSettingsWrites(targets, projectSelected, patch);
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes)
      .then(() => {
        onSaved?.();
      })
      .finally(() => {
        writeInFlight.current = false;
        setPendingTargets(null);
        setPendingWrites((count) => count - 1);
        const queued = queuedPatch.current;
        queuedPatch.current = null;
        // These targets may not show this write yet, so send it again with the
        // queued patch; project overrides are replaced whole.
        if (queued?.key === targetsKey) write({ ...patch, ...queued.patch });
      });
  };
  const clearProjectOverrides = () => {
    if (
      writeInFlight.current ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planMobileScopedSettingsClear(targets, PAGE_PROJECT_KEYS[props.page]);
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      // Resending a draft over these pre-clear targets would undo the clear.
      queuedPatch.current = null;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
    });
  };
  const disabled = !canWriteSettings || pendingWrites > 0 || !hasConnectedSelection;
  const managed = (...keys: string[]) => managedSettingReason(targets, keys, m);
  // A locked row keeps its explanation and says who manages it.
  const managedSubtitle = (key: string, subtitle: string) => {
    const reason = managed(key);
    return reason === undefined ? subtitle : gt`${{ subtitle }} ${{ reason }}`;
  };
  const runtimeModeChoices = withManagedRuntimeModeLimits(
    RUNTIME_MODE_CHOICES,
    targets.map((target) => target.environment.serverConfig.managedPolicy),
    m,
  );
  const disabledFor = (key: string) =>
    disabled ||
    managed(key) !== undefined ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(
        key as (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number],
      ));

  const promptSuggestionEnabledFor = (target: ScopedMobileSettingsTarget) =>
    target.environment.serverConfig.promptSuggestionSettings === true
      ? resolvePromptSuggestionPreference(target.settings, showPredictedMessages).enabled
      : target.settings.promptSuggestionsEnabled;
  const promptSuggestionValue =
    reference === null ||
    displayTargets.some(
      (target) => promptSuggestionEnabledFor(target) !== promptSuggestionEnabledFor(reference),
    )
      ? null
      : promptSuggestionEnabledFor(reference);
  const promptSuggestionManagedReason = displayTargets.some(
    ({ environment }) => environment.serverConfig.promptSuggestionSettings === true,
  )
    ? (managed("promptSuggestionPreference") ?? managed("promptSuggestionsEnabled"))
    : managed("promptSuggestionsEnabled");
  const promptSuggestionSubtitle =
    promptSuggestionManagedReason === undefined
      ? gt`Show a suggestion in the empty composer after a turn. Tab uses it on web and desktop, double-tap on mobile. Configure its source in Chat settings.`
      : gt`${{ subtitle: gt`Show a suggestion in the empty composer after a turn. Tab uses it on web and desktop, double-tap on mobile. Configure its source in Chat settings.` }} ${{ reason: promptSuggestionManagedReason }}`;
  const promptSuggestionDisabled =
    disabled ||
    promptSuggestionManagedReason !== undefined ||
    (!preferencesReady &&
      displayTargets.some(
        (target) =>
          target.environment.serverConfig.promptSuggestionSettings === true &&
          target.settings.promptSuggestionPreference === undefined,
      ));
  const writePromptSuggestion = (enabled: boolean) => {
    const hasModern = targets.some(
      ({ environment }) => environment.serverConfig.promptSuggestionSettings === true,
    );
    const hasLegacy = targets.some(
      ({ environment }) => environment.serverConfig.promptSuggestionSettings !== true,
    );
    write({
      ...(hasModern
        ? { promptSuggestionPreference: { enabled, legacyModelEnabled: showPredictedMessages } }
        : {}),
      ...(hasLegacy ? { promptSuggestionsEnabled: enabled } : {}),
    });
  };

  return (
    <SettingsScreen title={m(PAGE_TITLES[props.page])} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasConnectedSelection || reference === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {scopeConfigPending
              ? gt`Loading…`
              : projectSelected
                ? gt`Select a project with a checkout on a connected environment.`
                : gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          <>
            <ManagedPolicyNotice targets={targets} />
            {projectSelected ? (
              <SettingsProjectOverridesSection
                projectLabel={selectedProject?.label ?? t("Unavailable project")}
                hasOverrides={targets.some((target) =>
                  PAGE_PROJECT_KEYS[props.page].some((key) => target.sources[key] === "project"),
                )}
                pending={pendingWrites > 0}
                disabled={!canWriteSettings}
                onClear={clearProjectOverrides}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <SettingsSection
                  title={t("Default workspace")}
                  footer={managed("defaultThreadEnvMode")}
                  trailing={
                    pendingWrites === 0 && isMixed("defaultThreadEnvMode") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {WORKSPACE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("defaultThreadEnvMode") &&
                        uniform("defaultThreadEnvMode") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("defaultThreadEnvMode")}
                      onPress={() => write({ defaultThreadEnvMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={t("Default permissions")}
                  footer={managed("defaultRuntimeMode")}
                  trailing={
                    pendingWrites === 0 && uniform("defaultRuntimeMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {runtimeModeChoices.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={choice.disabledReason ?? m(choice.description)}
                      selected={uniform("defaultRuntimeMode") === choice.mode}
                      separated={index > 0}
                      disabled={
                        disabledFor("defaultRuntimeMode") || choice.disabledReason !== undefined
                      }
                      onPress={() => write({ defaultRuntimeMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={t("Response streaming")}
                  footer={managed("responseStreamingMode")}
                  trailing={
                    pendingWrites === 0 && uniform("responseStreamingMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {STREAMING_CHOICES.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={uniform("responseStreamingMode") === choice.mode}
                      separated={index > 0}
                      disabled={disabledFor("responseStreamingMode")}
                      onPress={() => write({ responseStreamingMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                {projectSelected ? null : (
                  <SettingsSection>
                    <SettingsSwitchRow
                      icon="text.bubble"
                      label={gt`Suggest next prompt`}
                      subtitle={promptSuggestionSubtitle}
                      value={promptSuggestionValue}
                      disabled={promptSuggestionDisabled}
                      onValueChange={writePromptSuggestion}
                    />
                  </SettingsSection>
                )}
                <SettingsSection title={t("Preview browser")}>
                  <SettingsSwitchRow
                    icon="globe"
                    label={t("Agent browser access")}
                    subtitle={managedSubtitle(
                      "enableAgentBrowserAccess",
                      gt`Allow agents to use the in-app preview browser.`,
                    )}
                    value={uniform("enableAgentBrowserAccess")}
                    disabled={disabledFor("enableAgentBrowserAccess")}
                    onValueChange={(value) => write({ enableAgentBrowserAccess: value })}
                  />
                </SettingsSection>
                {!projectSelected &&
                  targets.every(
                    ({ environment }) =>
                      environment.serverConfig.environment.capabilities.threadGroups === true,
                  ) && (
                    <SettingsSection title={gt`Thread groups`}>
                      <SettingsSwitchRow
                        icon="square.grid.2x2"
                        label={gt`Enable thread groups`}
                        subtitle={managedSubtitle(
                          "threadGroupsEnabled",
                          gt`Keep a machine's related threads together in the thread list, with threads from other projects and machines. Its agents can read and change groups. Turn it on for each machine. Long press a thread to add it to a group, or a group's heading to rename or ungroup it.`,
                        )}
                        value={uniform("threadGroupsEnabled")}
                        disabled={disabledFor("threadGroupsEnabled")}
                        onValueChange={(value) => write({ threadGroupsEnabled: value })}
                      />
                    </SettingsSection>
                  )}
                {!projectSelected && (
                  <SettingsSection title={gt`Background compaction`}>
                    <SettingsSwitchRow
                      icon="arrow.down.right.and.arrow.up.left"
                      label={gt`Background compaction`}
                      subtitle={managedSubtitle(
                        "backgroundCompactionEnabled",
                        m(backgroundCompactionDescription),
                      )}
                      value={uniform("backgroundCompactionEnabled")}
                      disabled={disabledFor("backgroundCompactionEnabled")}
                      onValueChange={(value) => write({ backgroundCompactionEnabled: value })}
                    />
                  </SettingsSection>
                )}
                <AutoSettleSettingsRows write={write} pending={pendingWrites > 0} />
                {rememberedApprovals.length > 0 ? (
                  <SettingsSection>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: approvalsOpen }}
                      accessibilityLabel={[
                        m(T3_TOOLS_TITLE),
                        m(alwaysAllowedCount(rememberedApprovals.length)),
                      ].join(", ")}
                      className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-60"
                      onPress={() => setApprovalsOpen(!approvalsOpen)}
                    >
                      <SymbolView
                        name="wrench.and.screwdriver"
                        size={22}
                        tintColorClassName="accent-icon"
                      />
                      <Text textRole="body" className="flex-1 text-foreground">
                        {m(T3_TOOLS_TITLE)}
                      </Text>
                      <Text
                        textRole="footnote"
                        className="max-w-[40%] text-right text-foreground-muted"
                      >
                        {m(alwaysAllowedCount(rememberedApprovals.length))}
                      </Text>
                      <SymbolView
                        name={approvalsOpen ? "chevron.down" : "chevron.right"}
                        size={16}
                        tintColorClassName="accent-chevron"
                      />
                    </Pressable>
                    {approvalsOpen ? (
                      <>
                        {rememberedApprovals.map((entry) => {
                          const { approval, environmentId, detail } = entry;
                          const disabled = !writableEnvironments.has(environmentId);
                          return (
                            <View
                              key={JSON.stringify([
                                environmentId,
                                codexMcpToolApprovalKey(approval),
                              ])}
                              className="min-h-16 flex-row items-center gap-2 border-t border-border-subtle ps-4 pe-1"
                            >
                              <View className="min-w-0 flex-1 gap-1 py-3">
                                <Text textRole="body" className="text-foreground">
                                  {approval.tool}
                                </Text>
                                <Text textRole="footnote" className="text-foreground-muted">
                                  {detail}
                                </Text>
                              </View>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
                                className="min-h-[48px] justify-center px-3 active:opacity-60 disabled:opacity-45"
                                disabled={disabled}
                                onPress={() =>
                                  void writeSettings(targets, revokeToolApprovalWrites([entry]))
                                }
                              >
                                <Text className="text-sm font-t3-medium text-primary-text">{gt`Revoke`}</Text>
                              </Pressable>
                            </View>
                          );
                        })}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Reset all`}
                          className="min-h-[48px] items-center justify-center border-t border-border-subtle px-4 active:opacity-60 disabled:opacity-45"
                          disabled={
                            !rememberedApprovals.every(({ environmentId }) =>
                              writableEnvironments.has(environmentId),
                            )
                          }
                          onPress={() =>
                            void writeSettings(
                              targets,
                              revokeToolApprovalWrites(rememberedApprovals),
                            )
                          }
                        >
                          <Text
                            textRole="body"
                            className="text-danger-foreground"
                          >{gt`Reset all`}</Text>
                        </Pressable>
                      </>
                    ) : null}
                  </SettingsSection>
                ) : null}
              </>
            ) : null}

            {props.page === "source-control" ? (
              <>
                {projectSelected ? null : (
                  <SourceControlProvidersSection
                    environments={selectedTargets}
                    canWrite={(environmentId) => writableEnvironments.has(environmentId)}
                  />
                )}
                {projectSelected ? null : (
                  <>
                    {selectedTargets.map((environment) => (
                      <SourceControlToolsSection
                        key={`tools:${environment.environmentId}`}
                        environment={environment}
                      />
                    ))}
                  </>
                )}
                <SettingsSection title={t("Pull requests")}>
                  <SettingsSwitchRow
                    icon={PullRequestGlyph.merged}
                    label={t("Remove agent credits when merging")}
                    subtitle={managedSubtitle(
                      "removeAgentCreditsOnMerge",
                      gt`Remove recognized agent credits from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.`,
                    )}
                    value={uniform("removeAgentCreditsOnMerge")}
                    disabled={disabledFor("removeAgentCreditsOnMerge")}
                    onValueChange={(value) => write({ removeAgentCreditsOnMerge: value })}
                  />
                </SettingsSection>
                <SettingsSection title={t("Default branch")}>
                  <SettingsSwitchRow
                    icon="arrow.down.circle"
                    label={t("Automatically pull")}
                    subtitle={managedSubtitle(
                      "defaultAutoPull",
                      gt`Keep the default branch current when there are no local changes.`,
                    )}
                    value={uniform("defaultAutoPull")}
                    disabled={disabledFor("defaultAutoPull")}
                    onValueChange={(value) => write({ defaultAutoPull: value })}
                  />
                </SettingsSection>
                <SettingsSection title={gt`Clones`}>
                  <SettingsSwitchRow
                    icon="folder"
                    label={gt`Clone into host folders`}
                    subtitle={gt`Clones go to ${{ path: "github.com/owner/repo" }} under the Add project folder, like ${{ tool: "ghq" }}.`}
                    value={uniform("ghqCloneLayout")}
                    disabled={disabledFor("ghqCloneLayout")}
                    onValueChange={(value) => write({ ghqCloneLayout: value })}
                  />
                </SettingsSection>
              </>
            ) : null}

            {props.page === "worktrees" ? (
              <>
                <SettingsSection
                  title={t("Branches")}
                  footer={t(
                    "Show remote branches with commits in the last N days. Default: {days} days. Use 0 for no age limit. Local and default branches remain visible.",
                    { days: DEFAULT_SERVER_SETTINGS.remoteBranchDisplayDays },
                  )}
                  trailing={
                    isMixed("remoteBranchDisplayDays") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  <View className="flex-row items-center justify-between gap-4 px-4 py-3">
                    <Text className="flex-1 text-base text-foreground">
                      {t("Remote branch display days")}
                    </Text>
                    <RemoteBranchDisplayDaysField
                      key={targetsKey}
                      value={uniform("remoteBranchDisplayDays")}
                      disabled={disabledFor("remoteBranchDisplayDays")}
                      onChange={(value) => write({ remoteBranchDisplayDays: value })}
                    />
                  </View>
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("Hide merged remote branches")}
                    subtitle={t(
                      "Hide remote branches already merged into main or master. Local and default branches remain visible.",
                    )}
                    value={uniform("hideMergedRemoteBranches")}
                    disabled={disabledFor("hideMergedRemoteBranches")}
                    onValueChange={(value) => write({ hideMergedRemoteBranches: value })}
                  />
                </SettingsSection>
                <SettingsSection title={t("Creation")}>
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("Shared dependencies")}
                    subtitle={managedSubtitle(
                      "worktreeSharedDependencies",
                      "Share pnpm packages across worktrees while keeping dependency versions independent. Applies to setup scripts and new terminals; reinstall dependencies to change existing worktrees.",
                    )}
                    value={uniform("worktreeSharedDependencies")}
                    disabled={disabledFor("worktreeSharedDependencies")}
                    onValueChange={(value) => write({ worktreeSharedDependencies: value })}
                  />
                  {!projectSelected &&
                    targets.every(
                      ({ environment }) =>
                        environment.serverConfig.environment.capabilities.fastWorktreeCheckout ===
                        true,
                    ) && (
                      <SettingsSwitchRow
                        icon="bolt.circle"
                        label={gt`Fast worktree checkout`}
                        subtitle={
                          managed("fastWorktreeCheckout") ??
                          gt`On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`
                        }
                        value={uniform("fastWorktreeCheckout")}
                        disabled={disabledFor("fastWorktreeCheckout")}
                        onValueChange={(value) => write({ fastWorktreeCheckout: value })}
                      />
                    )}
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("Start from remote")}
                    subtitle={managedSubtitle(
                      "newWorktreesStartFromOrigin",
                      "Uses the latest commit of the base branch’s tracked remote branch, or the same-named branch on origin. If that remote branch is missing, new worktree creation stops. Turn this off to use a local branch.",
                    )}
                    value={uniform("newWorktreesStartFromOrigin")}
                    disabled={disabledFor("newWorktreesStartFromOrigin")}
                    onValueChange={(value) => write({ newWorktreesStartFromOrigin: value })}
                  />
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("New thread worktrees: main/master only")}
                    subtitle={managed("newWorktreesMainBranchOnly")}
                    value={uniform("newWorktreesMainBranchOnly")}
                    disabled={disabledFor("newWorktreesMainBranchOnly")}
                    onValueChange={(value) => write({ newWorktreesMainBranchOnly: value })}
                  />
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("Subagent and side chat worktrees: main/master only")}
                    subtitle={managed("childWorktreesMainBranchOnly")}
                    value={uniform("childWorktreesMainBranchOnly")}
                    disabled={disabledFor("childWorktreesMainBranchOnly")}
                    onValueChange={(value) => write({ childWorktreesMainBranchOnly: value })}
                  />
                </SettingsSection>
                <SettingsSection
                  title={t("Worktree submodules")}
                  footer={managed("worktreeSubmodules")}
                  trailing={
                    pendingWrites === 0 && isMixed("worktreeSubmodules") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {SUBMODULE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("worktreeSubmodules") &&
                        uniform("worktreeSubmodules") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("worktreeSubmodules")}
                      onPress={() => write({ worktreeSubmodules: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <BranchNamingSettings
                  key={targetsKey}
                  mode={uniform("branchNamingMode")}
                  prefix={uniform("branchNamePrefix")}
                  instructions={uniform("branchNameInstructions")}
                  disabled={{
                    mode: disabledFor("branchNamingMode"),
                    prefix: disabledFor("branchNamePrefix"),
                    instructions: disabledFor("branchNameInstructions"),
                  }}
                  onChange={write}
                />
                <SettingsSection title={t("Cleanup")}>
                  <SettingsSwitchRow
                    icon="trash"
                    label={t("Automatically delete merged branches and worktrees")}
                    subtitle={t(
                      mergedCleanupSupported
                        ? "Automatically remove local branches and worktrees merged into main or master, and worktrees whose pull request is merged into the default branch. Keeps project checkouts, uncommitted changes, locked worktrees, active work, and remote branches."
                        : "Update the selected environments to use storage cleanup, or choose a machine that supports it.",
                    )}
                    value={mergedCleanupMixed ? null : (mergedCleanup?.checked ?? false)}
                    disabled={disabledFor("autoDeleteMergedBranches") || !mergedCleanupSupported}
                    onValueChange={(value) => write({ autoDeleteMergedBranches: value })}
                  />
                </SettingsSection>
                {selectedTargets.map((environment) => (
                  <ManagedWorktreesSection
                    key={`${environment.environmentId}:${selectedProjectKey}`}
                    environmentId={environment.environmentId}
                    label={environment.label}
                    {...(projectSelected
                      ? {
                          projectIds: targets
                            .filter(
                              (target) =>
                                target.environment.environmentId === environment.environmentId,
                            )
                            .flatMap((target) => (target.projectId ? [target.projectId] : [])),
                        }
                      : {})}
                  />
                ))}
              </>
            ) : null}

            {props.page === "maintenance" ? (
              <>
                {!projectSelected ? (
                  <DatabaseStorageNotice
                    targets={selectedTargets.filter(
                      (target) =>
                        target.serverConfig.environment.capabilities.databaseStorage === true,
                    )}
                  />
                ) : null}
                {!projectSelected ? (
                  <SettingsSection title={t("Manage environments")}>
                    {selectedTargets.map((target) => (
                      <SettingsRow
                        key={target.environmentId}
                        icon="server.rack"
                        label={target.label}
                        value={gt`Server and provider updates`}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentDetail", {
                            environmentId: target.environmentId,
                          })
                        }
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <SettingsSection title={t("Updates")}>
                  <SettingsSwitchRow
                    icon="arrow.clockwise"
                    label={t("Check provider updates")}
                    subtitle={managedSubtitle(
                      "enableProviderUpdateChecks",
                      projectSelected
                        ? gt`Environment-wide setting. Select All projects to change it.`
                        : gt`Check installed provider CLIs for newer versions and fetch model catalog updates. When off, new models may not appear.`,
                    )}
                    value={uniform("enableProviderUpdateChecks")}
                    disabled={disabledFor("enableProviderUpdateChecks")}
                    onValueChange={(value) => write({ enableProviderUpdateChecks: value })}
                  />
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="arrow.uturn.forward"
                      label={t("Continue after restart")}
                      subtitle={managedSubtitle(
                        "continueThreadsAfterServerUpdate",
                        gt`Resume interrupted threads after an update or restart.`,
                      )}
                      value={uniform("continueThreadsAfterServerUpdate")}
                      disabled={disabledFor("continueThreadsAfterServerUpdate")}
                      onValueChange={(value) => write({ continueThreadsAfterServerUpdate: value })}
                    />
                  </View>
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="bolt.circle"
                      label={t("Keep awake while agents work")}
                      subtitle={managedSubtitle(
                        "keepAwakeWhileAgentsWork",
                        t(
                          projectSelected
                            ? "Environment-wide setting. Select All projects to change it."
                            : "Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.",
                        ),
                      )}
                      value={uniform("keepAwakeWhileAgentsWork")}
                      disabled={disabledFor("keepAwakeWhileAgentsWork")}
                      onValueChange={(value) => write({ keepAwakeWhileAgentsWork: value })}
                    />
                  </View>
                </SettingsSection>
                <SettingsSection title={gt`Bot`}>
                  <SettingsSwitchRow
                    icon={botSymbolName(reference.settings.botIcon)}
                    label={gt`Bot`}
                    subtitle={managedSubtitle(
                      "botEnabled",
                      projectSelected
                        ? gt`Environment-wide setting. Select All projects to change it.`
                        : gt`Coordinate projects, threads, and pull requests through a single persistent assistant.`,
                    )}
                    value={uniform("botEnabled")}
                    disabled={disabledFor("botEnabled")}
                    onValueChange={(value) => write({ botEnabled: value })}
                  />
                  {displayTargets.some((target) => target.settings.botEnabled === true) ? (
                    <View className="border-t border-border-subtle">
                      <SettingsRow
                        icon={botSymbolName(reference.settings.botIcon)}
                        label={gt`Configure in Agents`}
                        value={effectiveBotName(reference.settings.botName)}
                        valuePosition="trailing"
                        target="SettingsBot"
                      />
                    </View>
                  ) : null}
                </SettingsSection>
                <SettingsSection title={t("Meituan integration")}>
                  <SettingsSwitchRow
                    icon="cube"
                    label={t("Enable Meituan integration")}
                    subtitle={managedSubtitle(
                      "meituanIntegrationEnabled",
                      projectSelected
                        ? gt`Environment-wide setting. Select All projects to change it.`
                        : t(
                            "Connect Meituan Code, MEP ONES / MCM, DaXiang, Meituan Skills, and OIDC. Turning it off hides Meituan integration and pauses automatic activity while retaining saved settings and history.",
                          ),
                    )}
                    value={uniform("meituanIntegrationEnabled")}
                    disabled={
                      disabledFor("meituanIntegrationEnabled") ||
                      !displayTargets.every(
                        (target) =>
                          target.environment.serverConfig.environment.capabilities
                            .meituanIntegration === true,
                      )
                    }
                    onValueChange={(value) => {
                      if (value) {
                        const legacyRescanEnvironmentIds = new Set(
                          displayTargets
                            .filter((target) => {
                              const capabilities =
                                target.environment.serverConfig.environment.capabilities;
                              return (
                                capabilities.sourceControlToolMaintenance === true &&
                                capabilities.toolStatusFollowsSettings !== true
                              );
                            })
                            .map((target) => target.environment.environmentId),
                        );
                        write(
                          { meituanIntegrationEnabled: true },
                          legacyRescanEnvironmentIds.size > 0
                            ? () => {
                                for (const environmentId of legacyRescanEnvironmentIds) {
                                  void refreshTools({ environmentId, input: {} });
                                }
                              }
                            : undefined,
                        );
                        return;
                      }
                      Dialog.confirm({
                        title: t("Meituan integration"),
                        message: t(
                          "Pause Meituan integration on this environment? Saved settings and history are retained. WeChat, GitHub and local tasks are unaffected.",
                        ),
                        confirmText: t("Disable"),
                        destructive: true,
                        onConfirm: () => write({ meituanIntegrationEnabled: false }),
                      });
                    }}
                  />
                  {displayTargets.some(
                    (target) => target.settings.meituanIntegrationEnabled === true,
                  ) ? (
                    <View className="border-t border-border-subtle">
                      <SettingsRow
                        icon="cube"
                        label={t("Configure Meituan integration")}
                        target="SettingsMeituan"
                      />
                    </View>
                  ) : null}
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function MixedValuesLabel(props: { readonly projectSelected: boolean }) {
  const t = useUiTranslation();
  const gt = useGT();
  return (
    <Text
      accessibilityLabel={
        props.projectSelected
          ? gt`Selected project checkouts use different values`
          : gt`Selected environments use different values`
      }
      className="px-2 text-sm text-foreground-muted android:px-4"
    >
      {t("Mixed")}
    </Text>
  );
}

/** Locked settings are refused when saved; say so before the user tries. */
function ManagedPolicyNotice(props: { readonly targets: readonly ScopedMobileSettingsTarget[] }) {
  const organizations = [
    ...new Set(
      props.targets.flatMap((target) => {
        const policy = target.environment.serverConfig.managedPolicy;
        return policy !== undefined && policy.lockedSettings.length > 0
          ? [policy.organization]
          : [];
      }),
    ),
  ];
  if (organizations.length === 0) return null;
  return (
    <Text className="px-2 text-sm text-foreground-muted android:px-4">
      <T>
        Some settings are managed by <Var>{organizations.join(", ")}</Var> and cannot be changed
        here.
      </T>
    </Text>
  );
}
