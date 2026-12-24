import { useEnvironmentSymbol } from "../../components/EnvironmentMachineSymbol";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import type { TextSettingKey } from "@t3tools/client-runtime/settings-text";
import {
  planEnvironmentPatches,
  scopedSettingsAreMixed,
  type ScopedSettingsTarget,
  uniformMobileSetting,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  CUSTOM_WRITING_PLACEHOLDER,
  REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER,
  uniformWritingStyle,
} from "@t3tools/client-runtime/source-control-writing";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import {
  codexMcpToolApprovalKey,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts/settings";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import { useState } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RUNTIME_MODE_CHOICES } from "../threads/thread-settings-options";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { DatabaseStorageNotice } from "./components/DatabaseStorageNotice";
import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { SettingsSection } from "./components/SettingsSection";
import { SettingSwitch } from "./components/SettingSwitch";
import { IssueTrackerList } from "./components/IssueTrackerList";
import { ProjectAccountSection } from "./components/SourceControlAccounts";
import { VersionControlSection } from "./components/VersionControlSection";
import { SourceControlProviderList } from "./components/SourceControlProviderList";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import {
  SourceControlWritingSections,
  type WritingInstructions,
} from "./components/SourceControlWritingSections";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { ModelSettingRow } from "./ModelSetting";
import { TextSettingRow, TextSettingSheet } from "./TextSetting";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";
import { InstructionsSheet } from "./InstructionsSheet";
import type { SettingsTarget } from "./settings-environment-filter";
import {
  BRANCH_NAMING_CHOICES,
  BranchNamesSection,
  WorktreeCleanupSection,
  WorktreeLocationRow,
} from "./WorktreeSettings";
import { SaveTextsOnLeave, useWorktreeTexts } from "./useWorktreeTexts";
import { MERGE_METHODS } from "../pull-requests/pullRequestActions";
import { SettingSourcesRow } from "./SettingSourcesRouteScreen";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import {
  AgentFeedbackSection,
  BackgroundActivitySection,
  StorageCleanupSections,
} from "./MaintenanceSections";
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
  const symbolOf = useEnvironmentSymbol();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const page = useScopedSettingsTargets();
  const {
    selectedTargets,
    scopeConfigPending,
    projectGroups,
    selectedProject,
    projectSelected,
    targets,
    writableEnvironments,
    availability,
    write,
  } = page;
  const targetsKey = targets
    .map((target) => `${target.environmentId}:${target.projectId}`)
    .join(",");
  const reference = targets[0] ?? null;
  /** The value where it can be changed, so a locked environment does not read as Mixed. */
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(availability([key]).targets, key);
  // `uniform` folds a real null into "mixed"; nullable keys need the distinction.
  const isMixed = (key: keyof ServerSettings) =>
    scopedSettingsAreMixed(availability([key]).targets, [key]);
  const saveSettings = useSettingsWriter();
  const [textSetting, setTextSetting] = useState<TextSettingKey | null>(null);
  const [instructions, setInstructions] = useState<WritingInstructions | null>(null);
  const mergeMethodLabel = (method: ServerSettings["pullRequestMergeMethod"]) =>
    method === null ? gt`Last selected` : m(MERGE_METHODS[method].title);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    props.page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
  const revokeApprovals = (entries: Parameters<typeof revokeToolApprovalWrites>[0]) => {
    const writes = revokeToolApprovalWrites(entries);
    void saveSettings(selectedTargets, (current) =>
      planEnvironmentPatches(
        current,
        (id) => writes.find(({ environmentId }) => environmentId === id)?.patch ?? null,
        m,
      ),
    );
  };
  const lockNote = (...keys: string[]) => availability(keys).note;
  const disabledFor = (key: string) =>
    availability([key]).disabled ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey));

  /** One setting with a few choices: its value, and a menu that explains each of them. */
  const choiceRow = <K extends keyof ServerSettings>(
    key: K,
    icon: AppSymbolName | undefined,
    label: string,
    choices: ReadonlyArray<{
      readonly mode: ServerSettings[K];
      readonly label: string | Msg;
      readonly description: string | Msg;
    }>,
  ) => {
    const selected = isMixed(key)
      ? undefined
      : choices.find((choice) => choice.mode === availability([key]).targets[0]?.settings[key]);
    const offered = choices.filter((choice) => choice.mode !== null || !projectSelected);
    return (
      <SettingsSelectRow
        icon={icon}
        label={label}
        value={
          selected ? m(selected.label) : gt({ context: "values differ across targets" })`Mixed`
        }
        actions={offered.map((choice) => {
          // A policy can allow only some of the modes, on some of the environments.
          const { disabled, note } = availability({ [key]: choice.mode } as ServerSettingsPatch);
          return {
            id: String(choice.mode),
            title: m(choice.label),
            subtitle: note === undefined || note === lockNote(key) ? m(choice.description) : note,
            state: choice === selected ? "on" : "off",
            attributes: { disabled },
          };
        })}
        disabled={disabledFor(key)}
        onSelect={(id) => {
          const choice = offered.find(({ mode }) => String(mode) === id);
          if (choice) void write({ [key]: choice.mode } as ServerSettingsPatch);
        }}
      />
    );
  };

  // Older environments always use the T3 home folder.
  const offersLocation =
    props.page === "worktrees" &&
    !projectSelected &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.worktreesDirectory === true,
    );
  const texts = useWorktreeTexts({
    targetsKey,
    saved: {
      worktreesDirectory: uniform("worktreesDirectory"),
      branchNamePrefix: uniform("branchNamePrefix"),
      branchNameInstructions: uniform("branchNameInstructions"),
    },
    write,
  });
  const clearProjectOverrides = () => {
    texts.discard();
    void page.clear(PAGE_PROJECT_KEYS[props.page]);
  };

  return (
    <SettingsScreen
      title={m(PAGE_TITLES[props.page])}
      menus={[environmentMenu]}
      {...(texts.changed
        ? {
            confirm: {
              label: gt`Save`,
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
        {reference === null ? (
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
                hasOverrides={PAGE_PROJECT_KEYS[props.page].some((key) => {
                  const { targets: open, disabled } = availability([key]);
                  return !disabled && open.some((target) => target.sources[key] === "project");
                })}
                onClear={clearProjectOverrides}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <SettingsSection
                  separated
                  title={gt`New threads`}
                  footer={
                    lockNote(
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
                    targets={targets}
                    disabled={disabledFor("defaultModelSelection")}
                  />
                  {projectSelected ? null : (
                    <ModelSettingRow
                      icon="arrow.triangle.2.circlepath"
                      setting="fallbackModelSelection"
                      label={gt`Fallback model`}
                      targets={targets}
                      disabled={disabledFor("fallbackModelSelection")}
                    />
                  )}
                  {choiceRow("defaultThreadEnvMode", "folder", gt`Workspace`, WORKSPACE_CHOICES)}
                  {choiceRow(
                    "defaultRuntimeMode",
                    "exclamationmark.shield",
                    gt`Permissions`,
                    RUNTIME_MODE_CHOICES,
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
                      lockNote("responseStreamingMode"),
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
                    <SettingSwitch
                      page={page}
                      setting="promptSuggestionsEnabled"
                      icon="text.bubble"
                      label={gt`Suggest next prompt`}
                      description={gt`After each turn`}
                    />
                  )}
                  <SettingSwitch
                    page={page}
                    setting="enableAgentBrowserAccess"
                    icon="globe"
                    label={gt`Agent browser access`}
                    description={gt`Let agents use the browser`}
                  />
                </SettingsSection>
                <AutoSettleSettingsRows page={page} />
                <SettingsSection
                  separated
                  title={gt`Text generation`}
                  footer={lockNote("textGenerationModelSelection", "threadTitleInstructions")}
                >
                  <ModelSettingRow
                    icon="brain"
                    setting="textGenerationModelSelection"
                    label={gt`Model`}
                    targets={targets}
                    disabled={disabledFor("textGenerationModelSelection")}
                  />
                  <TextSettingRow
                    icon="textformat"
                    setting="threadTitleInstructions"
                    targets={targets}
                    disabled={disabledFor("threadTitleInstructions")}
                    onPress={() => setTextSetting("threadTitleInstructions")}
                  />
                </SettingsSection>
                {projectSelected ? null : (
                  <SettingsSection
                    title={gt`New projects`}
                    footer={lockNote("addProjectBaseDirectory")}
                  >
                    <TextSettingRow
                      icon="folder"
                      setting="addProjectBaseDirectory"
                      targets={targets}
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
                                onPress={() => revokeApprovals([entry])}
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
                          onPress={() => revokeApprovals(rememberedApprovals)}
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
                    disabled={availability(["sourceControlHosts"]).disabled}
                  />
                ) : null}
                <SourceControlWritingSections
                  disabledFor={disabledFor}
                  lockNote={lockNote}
                  page={page}
                  onEditInstructions={setInstructions}
                />
                <SettingsSection
                  separated
                  title={gt`Merging`}
                  footer={
                    lockNote("pullRequestMergeMethod") ??
                    gt`Human co-authors stay. Merge queues and stack merges keep the credits.`
                  }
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
                      if (method !== undefined) void write({ pullRequestMergeMethod: method });
                    }}
                  />
                  <SettingSwitch
                    page={page}
                    setting="removeAgentCreditsOnMerge"
                    icon="person.fill.xmark"
                    label={gt`Remove agent credits`}
                    description={gt`When merging pull requests`}
                  />
                </SettingsSection>
                <SettingsSection title={gt`Default branch`}>
                  <SettingSwitch
                    page={page}
                    setting="defaultAutoPull"
                    icon="arrow.down.circle"
                    label={gt`Automatically pull`}
                    description={gt`Only without local changes`}
                  />
                </SettingsSection>
                {projectSelected ? null : (
                  <SettingsSection title={gt`Clones`}>
                    <SettingSwitch
                      page={page}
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
                <SettingsSection
                  title={gt`New worktrees`}
                  footer={gt`Uses your local branch if the remote one is missing.`}
                >
                  <SettingSwitch
                    page={page}
                    setting="newWorktreesStartFromOrigin"
                    icon="arrow.triangle.branch"
                    label={gt`Start from remote`}
                    description={gt`Use the latest remote commit`}
                  />
                </SettingsSection>
                <SettingsSection
                  separated
                  footer={
                    lockNote(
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
                  managed={lockNote(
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
                <WorktreeCleanupSection page={page} />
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
                        icon={symbolOf(target.environmentId)}
                        label={target.label}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentDetail", {
                            environmentId: target.environmentId,
                          })
                        }
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <SettingsSection separated title={gt`Updates`}>
                  <SettingSwitch
                    page={page}
                    setting="enableProviderUpdateChecks"
                    icon="arrow.clockwise"
                    label={gt`Check provider updates`}
                    description={gt`Also finds new models`}
                  />
                  <SettingSwitch
                    page={page}
                    setting="continueThreadsAfterServerUpdate"
                    icon="arrow.uturn.forward"
                    label={gt`Continue after restart`}
                    description={gt`Resumes interrupted threads`}
                  />
                  <SettingSwitch
                    page={page}
                    setting="keepAwakeWhileAgentsWork"
                    icon="bolt.circle"
                    label={gt`Keep computer awake`}
                    description={gt`While agents work, lid open`}
                  />
                </SettingsSection>
                {!projectSelected ? (
                  <>
                    <BackgroundActivitySection page={page} />
                    <StorageCleanupSections page={page} />
                    <AgentFeedbackSection page={page} />
                  </>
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
              : uniformWritingStyle(availability(["sourceControlWritingStyle"]).targets)
                  .customInstructions
          }
          placeholder={m(
            instructions === "reviewGuideInstructions"
              ? REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER
              : CUSTOM_WRITING_PLACEHOLDER,
          )}
          onSave={(text) =>
            write(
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

/** Locked settings are refused when saved; say so before the user tries. */
function ManagedPolicyNotice(props: {
  readonly targets: readonly ScopedSettingsTarget<SettingsTarget>[];
}) {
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
