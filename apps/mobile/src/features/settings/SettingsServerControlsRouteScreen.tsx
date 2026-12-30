import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  linuxMigrationConfirmation,
  parallelSubagentsDescription,
} from "@t3tools/client-runtime/contract-labels";
import { isAkCodeServer } from "@t3tools/shared/cliRelease";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  CUSTOM_WRITING_PLACEHOLDER,
  REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER,
  uniformWritingStyle,
} from "@t3tools/client-runtime/source-control-writing";
import { settingSwitch } from "@t3tools/client-runtime/scoped-switch";
import type { TextSettingKey } from "@t3tools/client-runtime/settings-text";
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
import * as Dialog from "../../components/ui/Dialog";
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
import { DatabaseStorageNotice } from "./components/DatabaseStorageNotice";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { SettingsSection } from "./components/SettingsSection";
import { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { IssueTrackerList } from "./components/IssueTrackerList";
import { ProjectAccountSection } from "./components/SourceControlAccounts";
import { VersionControlSection } from "./components/VersionControlSection";
import { SettingSwitch } from "./components/SettingSwitch";
import { SourceControlProviderList } from "./components/SourceControlProviderList";
import {
  SourceControlWritingSections,
  type WritingInstructions,
} from "./components/SourceControlWritingSections";
import { InstructionsSheet } from "./InstructionsSheet";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { ModelSettingRow } from "./ModelSetting";
import { SaveTextsOnLeave, useWorktreeTexts } from "./useWorktreeTexts";
import {
  BRANCH_NAMING_CHOICES,
  BranchNamesSection,
  WorktreeCleanupSection,
  WorktreeLocationRow,
} from "./WorktreeSettings";
import type { SettingsTarget } from "./settings-environment-filter";
import { TextSettingRow, TextSettingSheet } from "./TextSetting";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planServerSettingsWrites,
  uniformMobileSetting,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { MERGE_METHODS } from "../pull-requests/pullRequestActions";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { AutoSettleSettingsRows } from "./ThreadSettingsSections";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
} from "@t3tools/client-runtime/state/shared-settings";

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

/** Null reuses the method last picked on the device. */
const DEFAULT_MERGE_METHODS = [null, "merge", "squash", "rebase"] as const;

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
  const settingsPage = useScopedSettingsTargets();
  const {
    selectedTargets,
    scopeConfigPending,
    projectGroups,
    selectedProject,
    projectSelected,
    targets,
    writableEnvironments,
    canWriteSettings,
  } = settingsPage;
  const [pendingWrites, setPendingWrites] = useState(0);
  const writeInFlight = useRef(false);
  // Closing views can save after controls disable; queue those patches behind the pending write.
  const queuedPatch = useRef<{
    readonly key: string;
    readonly patch: ServerSettingsPatch;
    readonly settle: (saved: boolean) => void;
  } | null>(null);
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
    reference === null ||
    displayTargets.some((entry) => entry.settings[key] !== reference.settings[key]);
  const writeSettings = useSettingsWriter();
  const [textSetting, setTextSetting] = useState<TextSettingKey | null>(null);
  const mergeMethod = settingsPage.availability(["pullRequestMergeMethod"]);
  const mergeMethodValue = mergeMethod.targets[0]?.settings.pullRequestMergeMethod ?? null;
  const mergeMethodMixed = scopedSettingsAreMixed(mergeMethod.targets, ["pullRequestMergeMethod"]);
  const [instructions, setInstructions] = useState<WritingInstructions | null>(null);
  const mergeMethodLabel = (method: ServerSettings["pullRequestMergeMethod"]) =>
    method === null ? gt`Last selected` : m(MERGE_METHODS[method].title);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    props.page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
  /** Resolves whether everything saved. */
  const runWrites = async (
    plan: (current: typeof targets) => ReturnType<typeof planServerSettingsWrites>,
    after: () => void,
  ): Promise<boolean> => {
    if (plan(targets).length === 0) return true;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    const saved = await writeSettings(targets, plan);
    writeInFlight.current = false;
    setPendingTargets(null);
    setPendingWrites((count) => count - 1);
    after();
    return saved;
  };
  /** Resolves whether everything saved. */
  const write = async (patch: ServerSettingsPatch): Promise<boolean> => {
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      const joins = queued?.key === targetsKey;
      if (!joins) queued?.settle(false);
      return new Promise((resolve) => {
        queuedPatch.current = {
          key: targetsKey,
          patch: joins ? { ...queued.patch, ...patch } : patch,
          settle: (saved) => {
            if (joins) queued.settle(saved);
            resolve(saved);
          },
        };
      });
    }
    if (
      !hasConnectedSelection ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return false;
    const plan = (current: typeof targets) =>
      planServerSettingsWrites(current, projectSelected, patch);
    return runWrites(plan, () => {
      const queued = queuedPatch.current;
      queuedPatch.current = null;
      // These targets may not show this write yet, so send it again with the
      // queued patch; project overrides are replaced whole.
      if (queued?.key === targetsKey) void write({ ...patch, ...queued.patch }).then(queued.settle);
      else queued?.settle(false);
    });
  };

  // Older environments always use the T3 home folder.
  const offersLocation =
    props.page === "worktrees" &&
    !projectSelected &&
    targets.length > 0 &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.worktreesDirectory === true,
    );
  const offersFastCheckout =
    props.page === "worktrees" &&
    !projectSelected &&
    targets.length > 0 &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.fastWorktreeCheckout === true,
    );
  const texts = useWorktreeTexts({
    targetsKey,
    saved: {
      worktreesDirectory: uniformMobileSetting(displayTargets, "worktreesDirectory"),
      branchNamePrefix: uniformMobileSetting(displayTargets, "branchNamePrefix"),
      branchNameInstructions: uniformMobileSetting(displayTargets, "branchNameInstructions"),
    },
    write,
  });

  const clearProjectOverrides = () => {
    if (
      writeInFlight.current ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    texts.discard();
    const plan = (current: typeof targets) =>
      planMobileScopedSettingsClear(current, PAGE_PROJECT_KEYS[props.page]);
    void runWrites(plan, () => {
      // Resending a draft over these pre-clear targets would undo the clear.
      queuedPatch.current?.settle(false);
      queuedPatch.current = null;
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

  const switchState = (
    key:
      | "parallelSubagentsEnabled"
      | "promptSuggestionsEnabled"
      | "enableAgentBrowserAccess"
      | "newWorktreesStartFromOrigin"
      | "fastWorktreeCheckout",
  ) => ({
    ...settingSwitch(displayTargets, (settings) => settings[key], managed(key), m),
    disabled: disabledFor(key),
  });

  /** One setting with a few choices: its value, and a menu that explains each of them. */
  const choiceRow = <K extends keyof ServerSettings>(
    key: K,
    icon: AppSymbolName | undefined,
    label: string,
    choices: ReadonlyArray<{
      readonly mode: ServerSettings[K];
      readonly label: string | Msg;
      readonly description: string | Msg;
      readonly disabledReason?: string;
    }>,
  ) => {
    const selected = isMixed(key)
      ? undefined
      : choices.find((choice) => choice.mode === reference?.settings[key]);
    const offered = choices.filter((choice) => choice.mode !== null || !projectSelected);
    return (
      <SettingsSelectRow
        icon={icon}
        label={label}
        value={
          selected ? m(selected.label) : gt({ context: "values differ across targets" })`Mixed`
        }
        actions={offered.map((choice) => ({
          id: String(choice.mode),
          title: m(choice.label),
          subtitle: choice.disabledReason ?? m(choice.description),
          state: choice === selected ? "on" : "off",
          attributes: { disabled: choice.disabledReason !== undefined },
        }))}
        disabled={disabledFor(key)}
        onSelect={(id) => {
          const choice = offered.find(({ mode }) => String(mode) === id);
          if (choice) write({ [key]: choice.mode } as ServerSettingsPatch);
        }}
      />
    );
  };

  return (
    <SettingsScreen
      title={m(PAGE_TITLES[props.page])}
      menus={[environmentMenu]}
      {...(texts.changed
        ? {
            confirm: {
              label: gt`Save`,
              loading: pendingWrites > 0,
              onPress: () => {
                Keyboard.dismiss();
                texts.save();
              },
            },
          }
        : {})}
    >
      <SaveTextsOnLeave key={targetsKey} save={texts.save} />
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
                onClear={clearProjectOverrides}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <SettingsSection
                  separated
                  title={gt`New threads`}
                  footer={
                    managed(
                      "defaultModelSelection",
                      "fallbackModelSelection",
                      "defaultThreadEnvMode",
                      "defaultRuntimeMode",
                    ) ??
                    (projectSelected
                      ? undefined
                      : gt`The fallback is used when the model's provider is out of usage.`)
                  }
                >
                  <ModelSettingRow
                    icon="brain"
                    setting="defaultModelSelection"
                    label={gt`Model`}
                    targets={displayTargets}
                    disabled={disabledFor("defaultModelSelection")}
                  />
                  {projectSelected ? null : (
                    <ModelSettingRow
                      icon="arrow.triangle.2.circlepath"
                      setting="fallbackModelSelection"
                      label={gt`Fallback model`}
                      targets={displayTargets}
                      disabled={disabledFor("fallbackModelSelection")}
                    />
                  )}
                  {choiceRow("defaultThreadEnvMode", "folder", gt`Workspace`, WORKSPACE_CHOICES)}
                  {choiceRow(
                    "defaultRuntimeMode",
                    "exclamationmark.shield",
                    gt`Permissions`,
                    runtimeModeChoices,
                  )}
                </SettingsSection>
                <SettingsSection
                  separated
                  title={gt`Agents`}
                  footer={
                    [
                      projectSelected
                        ? undefined
                        : gt`Each suggested prompt costs an extra request on your plan.`,
                      managed("responseStreamingMode"),
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                >
                  {choiceRow(
                    "responseStreamingMode",
                    "text.alignleft",
                    gt({ context: "when an agent's answer appears" })`Streaming`,
                    STREAMING_CHOICES,
                  )}
                  {projectSelected ? null : (
                    <ScopedSwitchRow
                      icon="person.2"
                      label={gt`Parallel subagents`}
                      description={m(parallelSubagentsDescription)}
                      state={switchState("parallelSubagentsEnabled")}
                      saving={false}
                      onChange={(value) => write({ parallelSubagentsEnabled: value })}
                    />
                  )}
                  {projectSelected ? null : (
                    <ScopedSwitchRow
                      icon="text.bubble"
                      label={gt`Suggest next prompt`}
                      description={gt`After each turn`}
                      state={switchState("promptSuggestionsEnabled")}
                      saving={false}
                      onChange={(value) => write({ promptSuggestionsEnabled: value })}
                    />
                  )}
                  <ScopedSwitchRow
                    icon="globe"
                    label={gt`Agent browser access`}
                    description={gt`Let agents use the browser`}
                    state={switchState("enableAgentBrowserAccess")}
                    saving={false}
                    onChange={(value) => write({ enableAgentBrowserAccess: value })}
                  />
                </SettingsSection>
                <AutoSettleSettingsRows write={write} pending={pendingWrites > 0} />
                <SettingsSection
                  separated
                  title={gt`Text generation`}
                  footer={managed("textGenerationModelSelection", "threadTitleInstructions")}
                >
                  <ModelSettingRow
                    icon="brain"
                    setting="textGenerationModelSelection"
                    label={gt`Model`}
                    targets={displayTargets}
                    disabled={disabledFor("textGenerationModelSelection")}
                  />
                  <TextSettingRow
                    icon="textformat"
                    setting="threadTitleInstructions"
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
                      icon="folder"
                      setting="addProjectBaseDirectory"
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
                                  void writeSettings(targets, () =>
                                    revokeToolApprovalWrites([entry]),
                                  )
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
                            void writeSettings(targets, () =>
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
                  <SourceControlProviderList environments={selectedTargets} />
                )}
                {projectSelected ? null : <IssueTrackerList environments={selectedTargets} />}
                {projectSelected ? (
                  <ProjectAccountSection
                    targets={targets}
                    disabled={!canWriteSettings || managed("sourceControlHosts") !== undefined}
                  />
                ) : null}
                <SourceControlWritingSections
                  disabledFor={(key) => settingsPage.availability([key]).disabled}
                  lockNote={(...keys) => settingsPage.availability(keys).note}
                  page={settingsPage}
                  onEditInstructions={setInstructions}
                />
                <SettingsSection
                  separated
                  title={gt`Merging`}
                  footer={
                    mergeMethod.note ??
                    gt`Human co-authors stay. Merge queues and stack merges keep the credits.`
                  }
                >
                  <SettingsSelectRow
                    icon={PullRequestGlyph.merged}
                    label={gt({ context: "how a pull request is merged" })`Method`}
                    value={
                      mergeMethodMixed
                        ? gt({ context: "values differ across targets" })`Mixed`
                        : mergeMethodLabel(mergeMethodValue)
                    }
                    actions={
                      mergeMethod.disabled
                        ? []
                        : DEFAULT_MERGE_METHODS.map((method) => ({
                            id: method ?? "last",
                            title: mergeMethodLabel(method),
                            state:
                              !mergeMethodMixed && mergeMethodValue === method
                                ? ("on" as const)
                                : undefined,
                          }))
                    }
                    onSelect={(id) => {
                      const method = DEFAULT_MERGE_METHODS.find(
                        (entry) => (entry ?? "last") === id,
                      );
                      if (method !== undefined)
                        void settingsPage.write({ pullRequestMergeMethod: method });
                    }}
                  />
                  <SettingSwitch
                    page={settingsPage}
                    setting="removeAgentCreditsOnMerge"
                    icon="person.fill.xmark"
                    label={gt`Remove agent credits`}
                    description={gt`When merging pull requests`}
                  />
                </SettingsSection>
                <SettingsSection title={gt`Default branch`}>
                  <SettingSwitch
                    page={settingsPage}
                    setting="defaultAutoPull"
                    icon="arrow.down.circle"
                    label={gt`Automatically pull`}
                    description={gt`Only without local changes`}
                  />
                </SettingsSection>
                {projectSelected ? null : (
                  <SettingsSection title={gt`Clones`}>
                    <SettingsRow
                      icon="folder"
                      label={gt`Default Git clone folder`}
                      value={
                        uniform("defaultCloneDirectory") === undefined
                          ? gt`Mixed`
                          : uniform("defaultCloneDirectory") || gt`Same as Add project folder`
                      }
                      valuePosition="below"
                      disabled={disabledFor("defaultCloneDirectory")}
                      onPress={() => {
                        const current = uniform("defaultCloneDirectory") ?? "";
                        void Dialog.prompt({
                          title: gt`Default Git clone folder`,
                          message: gt`Git repos and GitHub URLs clone here unless you choose another folder. Leave empty to use the Add project folder.`,
                          initialValue: current,
                          confirmText: gt`Save`,
                          onConfirm: (next) => {
                            write({ defaultCloneDirectory: next.trim() });
                          },
                        });
                      }}
                    />
                    <SettingSwitch
                      page={settingsPage}
                      setting="ghqCloneLayout"
                      icon="folder"
                      label={gt`Clone into host folders`}
                      description={gt`Like ${{ path: "github.com/owner/repo" }}`}
                    />
                  </SettingsSection>
                )}
                {projectSelected ? null : <VersionControlSection environments={selectedTargets} />}
              </>
            ) : null}

            {props.page === "worktrees" ? (
              <>
                <SettingsSection>
                  <SettingsRow
                    icon="square.on.square"
                    label={gt`Manage worktrees`}
                    value={gt`Review branches and remove unused checkouts`}
                    valuePosition="below"
                    onPress={() =>
                      navigation.navigate("ManageWorktrees", {
                        targets: targets.map(({ environment, projectId }) => ({
                          environmentId: environment.environmentId,
                          projectId,
                        })),
                      })
                    }
                  />
                </SettingsSection>
                <SettingsSection
                  title={gt`New worktrees`}
                  footer={gt`Uses your local branch if the remote one is missing.`}
                >
                  <ScopedSwitchRow
                    icon="arrow.triangle.branch"
                    label={gt`Start from remote`}
                    description={gt`Use the latest remote commit`}
                    state={switchState("newWorktreesStartFromOrigin")}
                    saving={false}
                    onChange={(on) => void write({ newWorktreesStartFromOrigin: on })}
                  />
                </SettingsSection>
                {offersFastCheckout ? (
                  <SettingsSection
                    footer={gt`On Windows and Linux, prepares a new thread’s worktree while you type. If you don’t send, it’s deleted after five minutes. On a Mac, clones new worktrees from a cached checkout, which is deleted when you turn this off.`}
                  >
                    <ScopedSwitchRow
                      icon="bolt.circle"
                      label={gt`Fast worktree checkout`}
                      state={switchState("fastWorktreeCheckout")}
                      saving={false}
                      onChange={(on) => void write({ fastWorktreeCheckout: on })}
                    />
                  </SettingsSection>
                ) : null}
                <SettingsSection
                  separated
                  footer={
                    managed(
                      "worktreeSubmodules",
                      ...(offersLocation ? ["worktreesDirectory"] : []),
                    ) ??
                    (offersLocation
                      ? gt`A new location does not move existing worktrees.`
                      : undefined)
                  }
                >
                  {choiceRow("worktreeSubmodules", undefined, gt`Submodules`, SUBMODULE_CHOICES)}
                  {offersLocation ? (
                    <WorktreeLocationRow
                      field={texts.field("worktreesDirectory")}
                      disabled={disabledFor("worktreesDirectory")}
                    />
                  ) : null}
                </SettingsSection>
                <BranchNamesSection
                  mode={uniform("branchNamingMode")}
                  texts={texts}
                  managed={managed(
                    "branchNamingMode",
                    "branchNamePrefix",
                    "branchNameInstructions",
                  )}
                  disabled={{
                    prefix: disabledFor("branchNamePrefix"),
                    instructions: disabledFor("branchNameInstructions"),
                  }}
                >
                  {choiceRow(
                    "branchNamingMode",
                    undefined,
                    gt({ context: "how branch names are made" })`Naming`,
                    BRANCH_NAMING_CHOICES,
                  )}
                </BranchNamesSection>
                <WorktreeCleanupSection
                  targets={displayTargets}
                  projectSelected={projectSelected}
                  disabled={disabled}
                  managed={managed}
                  write={write}
                  onInherit={() => void write({ worktreeCleanup: null })}
                />
              </>
            ) : null}

            {props.page === "maintenance" ? (
              <>
                {!projectSelected && selectedTargets.length > 0 ? (
                  <MobileAkCodeMigrationSection targets={selectedTargets} />
                ) : null}
                {!projectSelected ? (
                  <DatabaseStorageNotice
                    targets={selectedTargets.filter(
                      (target) =>
                        target.serverConfig.environment.capabilities.databaseStorage === true,
                    )}
                  />
                ) : null}
                {!projectSelected && selectedTargets.length > 0 ? (
                  <MobileAkCodeMigrationSection targets={selectedTargets} />
                ) : null}
                {!projectSelected ? (
                  <SettingsSection title={gt`Manage environments`}>
                    {selectedTargets.map((target) => (
                      <SettingsRow
                        key={target.environmentId}
                        icon={
                          ENVIRONMENT_MACHINE_SYMBOLS[
                            resolveEnvironmentMachineKind(target.serverConfig)
                          ]
                        }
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
                {!projectSelected && selectedTargets.length > 0 ? (
                  <MobileAkCodeMigrationSection targets={selectedTargets} />
                ) : null}
                {!projectSelected ? (
                  <AgentFeedbackSection targets={selectedTargets} writable={writableEnvironments} />
                ) : null}
              </>
            ) : null}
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
              ? uniformMobileSetting(
                  settingsPage.availability([instructions]).targets,
                  "reviewGuideInstructions",
                )
              : uniformWritingStyle(settingsPage.availability([instructions]).targets)
                  .customInstructions
          }
          placeholder={m(
            instructions === "reviewGuideInstructions"
              ? REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER
              : CUSTOM_WRITING_PLACEHOLDER,
          )}
          onSave={(text) =>
            settingsPage.write(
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

function MobileAkCodeMigrationSection(props: { readonly targets: readonly SettingsTarget[] }) {
  const gt = useGT();
  const migrateTrack = useAtomCommand(serverEnvironment.migrateTrack, { reportFailure: true });
  const moveDataDir = useAtomCommand(serverEnvironment.moveDataDirectory, { reportFailure: true });
  const m = useMessages();
  const installAndMigrate = useAtomCommand(serverEnvironment.installAndMigrate, {
    reportFailure: true,
  });
  const [migrating, setMigrating] = useState(false);
  const [migrationErrors, setMigrationErrors] = useState<string[]>([]);
  const linuxHosts = props.targets.filter(
    (t) =>
      t.serverConfig.environment.platform?.os === "linux" &&
      !isAkCodeServer(t.serverConfig.environment),
  );
  const migrate = async () => {
    setMigrationErrors([]);
    setMigrating(true);
    const runMigration = async () => {
      for (const target of props.targets) {
        const switchHost = linuxHosts.includes(target) ? installAndMigrate : migrateTrack;
        const result = await switchHost({
          environmentId: target.environmentId,
          input: { track: "akcode" },
        });
        if (result._tag === "Failure") {
          const message = isAtomCommandInterrupted(result)
            ? gt`Headless runtime install failed`
            : atomCommandFailureMessage(result, m);
          setMigrationErrors((errors) => [...errors, target.label + ": " + message]);
        }
      }
    };
    await runMigration().finally(() => {
      setMigrating(false);
    });
  };
  const primary = props.targets[0];
  if (!primary) return null;
  return (
    <SettingsSection
      title={gt`AK Code migration & data folder`}
      footer={gt`Switch connected hosts between T3 Code and AK Code or move the shared .t3 data folder to another drive.`}
    >
      <SettingsRow
        icon="arrow.triangle.2.circlepath"
        label={gt`Migrate to AK Code`}
        value={migrationErrors.join("\n") || gt`Use shared data and disable official auto-updates`}
        valuePosition="below"
        onPress={() => {
          if (migrating) return;
          if (linuxHosts.length === 0) {
            void migrate();
            return;
          }
          void Dialog.confirm({
            title: gt`Migrate to AK Code`,
            message: linuxMigrationConfirmation(linuxHosts.map((t) => t.label).join(", "), m),
            confirmText: gt`Migrate to AK Code`,
            onConfirm: () => void migrate(),
          });
        }}
        disabled={migrating}
      />
      <View className="border-t border-border-subtle">
        <SettingsRow
          icon="arrow.uturn.backward"
          label={gt`Migrate back to T3 Code`}
          value={gt`Restore official T3 Code settings while keeping data`}
          valuePosition="below"
          onPress={() => {
            for (const target of props.targets) {
              void migrateTrack({
                environmentId: target.environmentId,
                input: { track: "t3code" },
              });
            }
          }}
        />
      </View>
      <View className="border-t border-border-subtle">
        <SettingsRow
          icon="internaldrive"
          label={gt`Move data directory`}
          value={gt`Save a new data folder on another drive (created if missing)`}
          valuePosition="below"
          onPress={() => {
            void Dialog.prompt({
              title: gt`Move data directory`,
              message: gt`Enter an absolute destination path (e.g. /mnt/seagate/akcode-data), or leave empty to reset to ~/.t3.`,
              initialValue: "",
              confirmText: gt`Save`,
              onConfirm: (raw) => {
                const trimmed = raw.trim();
                void moveDataDir({
                  environmentId: primary.environmentId,
                  input:
                    trimmed.length === 0
                      ? { resetToDefault: true }
                      : { targetBaseDir: trimmed, copyExisting: true },
                });
              },
            });
          }}
        />
      </View>
    </SettingsSection>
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
