import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import type { TextSettingKey } from "@t3tools/client-runtime/settings-text";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  CUSTOM_WRITING_PLACEHOLDER,
  REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER,
  uniformWritingStyle,
} from "@t3tools/client-runtime/source-control-writing";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  codexMcpToolApprovalKey,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type AgentFeedbackMode,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts/settings";
import { readEnvironmentScope } from "../../state/session";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";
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
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { IssueTrackerSection } from "./components/IssueTrackerSection";
import { ProjectAccountSection } from "./components/SourceControlAccounts";
import { VersionControlSection } from "./components/VersionControlSection";
import { SourceControlProvidersSection } from "./components/SourceControlProvidersSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import {
  SourceControlWritingSections,
  type WritingInstructions,
} from "./components/SourceControlWritingSections";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { ModelSettingRow } from "./ModelSetting";
import type { SettingsTarget } from "./settings-environment-filter";
import { TextSettingRow, TextSettingSheet } from "./TextSetting";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useScopedSettings, useSettingsWriter } from "./useSettingsWriter";
import { InstructionsSheet } from "./InstructionsSheet";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planServerSettingsWrites,
  uniformMobileSetting,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import {
  WorktreeCleanupSection,
  WorktreeLocationSection,
  useWorktreeLocation,
} from "./WorktreeSettings";
import { MERGE_METHODS } from "../pull-requests/pullRequestActions";
import { SettingSourcesRow } from "./SettingSourcesRouteScreen";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { BackgroundActivitySection, StorageCleanupSections } from "./MaintenanceSections";
import { AutoSettleSettingsRows } from "./ThreadSettingsSections";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
} from "@t3tools/client-runtime/state/shared-settings";

/** Null reuses the method last picked on the device. */
const DEFAULT_MERGE_METHODS = [null, "merge", "squash", "rebase"] as const;

type SettingsPage = "threads" | "source-control" | "worktrees" | "maintenance";

const PAGE_TITLES: Record<SettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Threads`,
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

const PAGE_PROJECT_KEYS: Record<SettingsPage, readonly ProjectScopedServerSettingKey[]> = {
  threads: [
    "defaultModelSelection",
    "defaultThreadEnvMode",
    "defaultRuntimeMode",
    "responseStreamingMode",
    "enableAgentBrowserAccess",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
    "textGenerationModelSelection",
    "threadTitleInstructions",
  ],
  "source-control": [
    "sourceControlWritingStyle",
    "sourceControlWriterModelSelection",
    "reviewGuideModelSelection",
    "reviewGuideInstructions",
    "pullRequestMergeMethod",
    "removeAgentCreditsOnMerge",
    "defaultAutoPull",
  ],
  worktrees: [
    "worktreeCleanup",
    "newWorktreesStartFromOrigin",
    "worktreeSubmodules",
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
  const gt = useGT();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const {
    selectedTargets,
    scopeConfigPending,
    projectGroups,
    selectedProject,
    projectSelected,
    targets,
    writableEnvironments,
    canWriteSettings,
  } = useScopedSettingsTargets();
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
  const displayTargets = pendingWrites > 0 && pendingTargets !== null ? pendingTargets : targets;
  const hasConnectedSelection = targets.length > 0;
  const reference = displayTargets[0] ?? null;
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(displayTargets, key);
  // `uniform` folds a real null into "mixed"; nullable keys need the distinction.
  const isMixed = (key: keyof ServerSettings) =>
    reference === null || scopedSettingsAreMixed(displayTargets, [key]);
  const writeSettings = useSettingsWriter();
  const [textSetting, setTextSetting] = useState<TextSettingKey | null>(null);
  const scoped = useScopedSettings();
  const [instructions, setInstructions] = useState<WritingInstructions | null>(null);
  const mergeMethodLabel = (method: ServerSettings["pullRequestMergeMethod"]) =>
    method === null ? gt`Last selected` : m(MERGE_METHODS[method].title);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    props.page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
  const write = (patch: ServerSettingsPatch) => {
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
    void writeSettings(targets, writes).finally(() => {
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
  const clearProjectOverrides = (keys = PAGE_PROJECT_KEYS[props.page]) => {
    if (
      writeInFlight.current ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planMobileScopedSettingsClear(targets, keys);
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

  // Older environments always use the T3 home folder.
  const offersLocation =
    props.page === "worktrees" &&
    !projectSelected &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.worktreesDirectory === true,
    );
  const location = useWorktreeLocation({
    targetsKey,
    saved: uniform("worktreesDirectory"),
    write,
  });

  return (
    <SettingsScreen
      title={m(PAGE_TITLES[props.page])}
      menus={[environmentMenu]}
      {...(offersLocation && location.changed
        ? {
            confirm: {
              label: gt`Save`,
              loading: pendingWrites > 0,
              onPress: () => {
                Keyboard.dismiss();
                location.save();
              },
            },
          }
        : {})}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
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
                projectLabel={selectedProject?.label ?? gt`Unavailable project`}
                hasOverrides={targets.some((target) =>
                  PAGE_PROJECT_KEYS[props.page].some((key) => target.sources[key] === "project"),
                )}
                pending={pendingWrites > 0}
                disabled={!canWriteSettings}
                onClear={() => clearProjectOverrides()}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <SettingsSection
                  title={gt`New threads`}
                  footer={
                    managed("defaultModelSelection", "fallbackModelSelection") ??
                    (projectSelected
                      ? undefined
                      : gt`The fallback is used when the model's provider is out of usage.`)
                  }
                >
                  <ModelSettingRow
                    setting="defaultModelSelection"
                    icon="robot"
                    label={gt`Model`}
                    targets={displayTargets}
                    disabled={disabledFor("defaultModelSelection")}
                  />
                  {projectSelected ? null : (
                    <ModelSettingRow
                      setting="fallbackModelSelection"
                      icon="arrow.uturn.forward"
                      label={gt`Fallback model`}
                      targets={displayTargets}
                      disabled={disabledFor("fallbackModelSelection")}
                    />
                  )}
                </SettingsSection>
                <SettingsSection
                  title={gt`Default workspace`}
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
                  title={gt`Default permissions`}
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
                  title={gt`Response streaming`}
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
                      subtitle={managedSubtitle(
                        "promptSuggestionsEnabled",
                        gt`Show a predicted next message in the empty composer after a turn, for providers that support it. Tab uses it on web and desktop, Space on mobile. Each is an extra cached request on your plan. Open threads may need a restart to pick up a change.`,
                      )}
                      value={uniform("promptSuggestionsEnabled")}
                      disabled={disabledFor("promptSuggestionsEnabled")}
                      onValueChange={(value) => write({ promptSuggestionsEnabled: value })}
                    />
                  </SettingsSection>
                )}
                <SettingsSection title={gt`Preview browser`}>
                  <SettingsSwitchRow
                    icon="globe"
                    label={gt`Agent browser access`}
                    subtitle={managedSubtitle(
                      "enableAgentBrowserAccess",
                      gt`Allow agents to use the in-app preview browser.`,
                    )}
                    value={uniform("enableAgentBrowserAccess")}
                    disabled={disabledFor("enableAgentBrowserAccess")}
                    onValueChange={(value) => write({ enableAgentBrowserAccess: value })}
                  />
                </SettingsSection>
                <AutoSettleSettingsRows write={write} pending={pendingWrites > 0} />
                <SettingsSection
                  title={gt`Text generation`}
                  footer={managed("textGenerationModelSelection", "threadTitleInstructions")}
                >
                  <ModelSettingRow
                    setting="textGenerationModelSelection"
                    icon="robot"
                    label={gt`Model`}
                    targets={displayTargets}
                    disabled={disabledFor("textGenerationModelSelection")}
                  />
                  <TextSettingRow
                    setting="threadTitleInstructions"
                    icon="text.alignleft"
                    targets={displayTargets}
                    disabled={disabledFor("threadTitleInstructions")}
                    onPress={() => setTextSetting("threadTitleInstructions")}
                  />
                </SettingsSection>
                {projectSelected ? null : (
                  <SettingsSection
                    title={gt`New projects`}
                    footer={managed("addProjectBaseDirectory")}
                  >
                    <TextSettingRow
                      setting="addProjectBaseDirectory"
                      icon="folder"
                      targets={displayTargets}
                      disabled={disabledFor("addProjectBaseDirectory")}
                      onPress={() => setTextSetting("addProjectBaseDirectory")}
                    />
                  </SettingsSection>
                )}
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
                {projectSelected ? null : <IssueTrackerSection environments={selectedTargets} />}
                {projectSelected ? (
                  <ProjectAccountSection
                    targets={targets}
                    disabled={!canWriteSettings || managed("sourceControlHosts") !== undefined}
                  />
                ) : (
                  <VersionControlSection environments={selectedTargets} />
                )}
                <SourceControlWritingSections
                  targets={displayTargets}
                  projectSelected={projectSelected}
                  disabledFor={disabledFor}
                  managed={managed}
                  onChange={write}
                  onEditInstructions={setInstructions}
                />
                <SettingsSection
                  title={gt`Merging`}
                  footer={[
                    gt`Human co-authors keep their credit.`,
                    managed("pullRequestMergeMethod", "removeAgentCreditsOnMerge"),
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  <SettingsSelectRow
                    icon={PullRequestGlyph.merged}
                    label={gt({ context: "how a pull request is merged" })`Method`}
                    value={
                      isMixed("pullRequestMergeMethod")
                        ? gt({ context: "values differ across targets" })`Mixed`
                        : mergeMethodLabel(uniform("pullRequestMergeMethod"))
                    }
                    actions={
                      disabledFor("pullRequestMergeMethod")
                        ? []
                        : DEFAULT_MERGE_METHODS.map((method) => ({
                            id: method ?? "last",
                            title: mergeMethodLabel(method),
                            state:
                              !isMixed("pullRequestMergeMethod") &&
                              uniform("pullRequestMergeMethod") === method
                                ? ("on" as const)
                                : undefined,
                          }))
                    }
                    onSelect={(id) => {
                      const method = DEFAULT_MERGE_METHODS.find(
                        (entry) => (entry ?? "last") === id,
                      );
                      if (method !== undefined) write({ pullRequestMergeMethod: method });
                    }}
                  />
                  <SettingsSwitchRow
                    icon="person.fill.xmark"
                    label={gt`Remove agent credits`}
                    value={uniform("removeAgentCreditsOnMerge")}
                    disabled={disabledFor("removeAgentCreditsOnMerge")}
                    onValueChange={(value) => write({ removeAgentCreditsOnMerge: value })}
                  />
                </SettingsSection>
                <SettingsSection
                  title={gt`Default branch`}
                  footer={managedSubtitle(
                    "defaultAutoPull",
                    gt`Keep the default branch current when there are no local changes.`,
                  )}
                >
                  <SettingsSwitchRow
                    icon="arrow.down.circle"
                    label={gt`Automatically pull`}
                    value={uniform("defaultAutoPull")}
                    disabled={disabledFor("defaultAutoPull")}
                    onValueChange={(value) => write({ defaultAutoPull: value })}
                  />
                </SettingsSection>
                <SettingsSection
                  title={gt`Clones`}
                  footer={managedSubtitle(
                    "ghqCloneLayout",
                    gt`Clones go to ${{ path: "github.com/owner/repo" }} under the Add project folder, like ${{ tool: "ghq" }}.`,
                  )}
                >
                  <SettingsSwitchRow
                    icon="folder"
                    label={gt`Clone into host folders`}
                    value={uniform("ghqCloneLayout")}
                    disabled={disabledFor("ghqCloneLayout")}
                    onValueChange={(value) => write({ ghqCloneLayout: value })}
                  />
                </SettingsSection>
              </>
            ) : null}

            {props.page === "worktrees" ? (
              <>
                <SettingsSection title={gt`New worktrees`}>
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={gt`Start from remote`}
                    subtitle={managedSubtitle(
                      "newWorktreesStartFromOrigin",
                      gt`Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.`,
                    )}
                    value={uniform("newWorktreesStartFromOrigin")}
                    disabled={disabledFor("newWorktreesStartFromOrigin")}
                    onValueChange={(value) => write({ newWorktreesStartFromOrigin: value })}
                  />
                </SettingsSection>
                {offersLocation ? (
                  <WorktreeLocationSection
                    location={location}
                    managed={managed("worktreesDirectory")}
                    disabled={disabledFor("worktreesDirectory")}
                  />
                ) : null}
                <WorktreeCleanupSection
                  targets={displayTargets}
                  projectSelected={projectSelected}
                  disabled={disabled}
                  managed={managed}
                  write={write}
                  onInherit={() => clearProjectOverrides(["worktreeCleanup"])}
                />
                <SettingsSection
                  title={gt`Worktree submodules`}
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
                  <SettingsSection title={gt`Manage environments`}>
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
                <SettingsSection title={gt`Updates`}>
                  <SettingsSwitchRow
                    icon="arrow.clockwise"
                    label={gt`Check provider updates`}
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
                      label={gt`Continue after restart`}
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
                      label={gt`Keep awake while agents work`}
                      subtitle={managedSubtitle(
                        "keepAwakeWhileAgentsWork",
                        projectSelected
                          ? gt`Environment-wide setting. Select All projects to change it.`
                          : gt`Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.`,
                      )}
                      value={uniform("keepAwakeWhileAgentsWork")}
                      disabled={disabledFor("keepAwakeWhileAgentsWork")}
                      onValueChange={(value) => write({ keepAwakeWhileAgentsWork: value })}
                    />
                  </View>
                </SettingsSection>
                {!projectSelected ? (
                  <>
                    <BackgroundActivitySection
                      targets={displayTargets}
                      disabled={disabled}
                      write={write}
                    />
                    <StorageCleanupSections
                      targets={displayTargets}
                      environments={selectedTargets}
                      writable={writableEnvironments}
                      pending={pendingWrites > 0}
                      disabled={disabled}
                      write={write}
                    />
                  </>
                ) : null}
                {!projectSelected ? (
                  <AgentFeedbackSection targets={selectedTargets} writable={writableEnvironments} />
                ) : null}
              </>
            ) : null}
            <SettingSourcesRow page={props.page} />
          </>
        )}
      </ScrollView>
      {textSetting === null ? null : (
        <TextSettingSheet
          setting={textSetting}
          targets={targets}
          projectSelected={projectSelected}
          onClose={() => setTextSetting(null)}
        />
      )}
      {instructions === null ? null : (
        <InstructionsSheet
          key={instructions}
          title={
            instructions === "reviewGuideInstructions"
              ? gt`Guide instructions`
              : gt`Writing instructions`
          }
          saved={
            instructions === "reviewGuideInstructions"
              ? uniform("reviewGuideInstructions")
              : uniformWritingStyle(displayTargets).customInstructions
          }
          placeholder={m(
            instructions === "reviewGuideInstructions"
              ? REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER
              : CUSTOM_WRITING_PLACEHOLDER,
          )}
          onSave={(text) =>
            scoped.save(
              instructions === "reviewGuideInstructions"
                ? { reviewGuideInstructions: text }
                : { sourceControlWritingStyle: { mode: "custom", customInstructions: text } },
            )
          }
          onClose={() => setInstructions(null)}
        />
      )}
    </SettingsScreen>
  );
}

const AGENT_FEEDBACK_CHOICES: ReadonlyArray<{
  readonly mode: AgentFeedbackMode;
  readonly label: string;
  readonly description: string;
}> = [
  { mode: "off", label: msg("Off"), description: msg("Agents send no feedback to the T3 team.") },
  {
    mode: "on-request",
    label: msg("When I ask"),
    description: msg("When you ask, you see a short report and send it if you approve."),
  },
  {
    mode: "auto",
    label: msg("Automatic"),
    description: msg("Agents also report T3 Code problems they hit on their own."),
  },
];

/** One choice list per connected machine that offers it, since each machine's own setting decides. */
function AgentFeedbackSection({
  targets,
  writable,
}: {
  readonly targets: readonly SettingsTarget[];
  readonly writable: ReadonlySet<EnvironmentId>;
}) {
  const gt = useGT();
  const m = useMessages();
  const supported = targets.filter(
    (environment) => environment.serverConfig.environment.capabilities.agentFeedback === true,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "agentFeedback update",
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      {supported.map((environment) => {
        const policy = environment.serverConfig.managedPolicy;
        const managed = isManagedSettingPath(policy, "agentFeedback");
        const mode = environment.serverConfig.settings.agentFeedback.mode;
        return (
          <SettingsSection
            key={environment.environmentId}
            title={
              targets.length === 1
                ? gt`Agent feedback`
                : gt`Agent feedback · ${{ label: environment.label }}`
            }
            {...(managed
              ? { footer: gt`Managed by ${{ organization: policy?.organization }}.` }
              : {})}
          >
            {AGENT_FEEDBACK_CHOICES.map((choice, index) => (
              <SettingsChoiceRow
                key={choice.mode}
                label={m(choice.label)}
                description={m(choice.description)}
                selected={mode === choice.mode}
                separated={index > 0}
                disabled={managed || !writable.has(environment.environmentId)}
                onPress={() =>
                  void updateSettings({
                    environmentId: environment.environmentId,
                    input: { patch: { agentFeedback: { mode: choice.mode } } },
                  })
                }
              />
            ))}
          </SettingsSection>
        );
      })}
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Reports go to the T3 team. A report you ask for is shown to you first in a card, with an
          outline of recent turns. Turn on Include the conversation there to add the messages of the
          turns the report is about.
        </T>
      </Text>
    </View>
  );
}

function MixedValuesLabel(props: { readonly projectSelected: boolean }) {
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
      <T>Mixed</T>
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
