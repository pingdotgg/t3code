import {
  AgentFeedbackSection,
  BackgroundActivitySection,
  StorageCleanupSections,
} from "./MaintenanceSections.tsx";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
} from "@t3tools/client-runtime/state/shared-settings";
import type { ModelSettingKey } from "@t3tools/client-runtime/settings-models";
import {
  TEXT_SETTINGS,
  type TextSettingKey,
  textSettingValue,
} from "@t3tools/client-runtime/settings-text";
import { autoSettleDays } from "@t3tools/client-runtime/setting-switch";
import {
  clampAutoSettleDays,
  planEnvironmentPatches,
  scopedSettingsAreMixed,
  uniformMobileSetting,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import type { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type ProjectScopedServerSettingKey,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  codexMcpToolApprovalKey,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
} from "@t3tools/contracts/settings";
import { msg, part, plural, type Msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { ServerSettingsPage, SettingsRoutes } from "../../routes.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, prompt } from "../../ui/uikit.ts";
import { Note, SettingsPage, ValueRow, SettingsJumpTarget } from "./controls.tsx";
import { MERGE_METHOD_LABELS } from "../pull-requests/pullRequestPresentation.ts";
import { SettingsFilterBar } from "./EnvironmentPicker.tsx";
import { ModelSettingRow } from "./ModelSettingRow.tsx";
import { DatabaseStorageNotice } from "./DatabaseStorageNotice.tsx";
import { saveSettings } from "./settingsWriter.ts";
import { type ScopedSettings, useScopedSettingsTargets } from "./useScopedSettingsTargets.ts";
import { SourceControlWritingSections } from "./SourceControlWriting.tsx";
import { SettingSourcesRow } from "./SettingSourcesScreen.tsx";
import { ProjectAccountSection } from "./SourceControlAccounts.tsx";
import { VersionControlSection } from "./VersionControlSection.tsx";
import { SourceControlProviderList } from "./SourceControlProviderList.tsx";
import { IssueTrackerSection } from "./SourceControlScreens.tsx";
import { SettingSwitch } from "./SettingSwitch.tsx";
import { SaveTextsOnLeave, useWorktreeTexts } from "./useWorktreeTexts.ts";
import {
  BRANCH_NAMING_CHOICES,
  BranchNamesSection,
  WorktreeCleanupSection,
  WorktreeLocationRow,
} from "./WorktreeSettings.tsx";

export const SERVER_SETTINGS_TITLES: Record<ServerSettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Threads`,
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

const PAGE_PROJECT_KEYS: Record<ServerSettingsPage, readonly ProjectScopedServerSettingKey[]> = {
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

interface Choice<T> {
  readonly value: T;
  readonly title: string | Msg;
  readonly description: string | Msg;
}

const WORKSPACE_CHOICES: ReadonlyArray<Choice<ThreadEnvMode | null>> = [
  {
    value: null,
    title: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or the current checkout."),
  },
  {
    value: "local",
    title: msg("Current checkout"),
    description: msg("Start new threads in the existing workspace."),
  },
  {
    value: "worktree",
    title: msg("New worktree"),
    description: msg("Give each new thread a separate checkout."),
  },
];

const RUNTIME_MODE_CHOICES: ReadonlyArray<Choice<RuntimeMode>> = [
  {
    value: "approval-required",
    title: msg("Supervised"),
    description: msg("Ask before commands and file changes."),
  },
  {
    value: "auto-accept-edits",
    title: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  {
    value: "auto",
    title: msg("Auto"),
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  {
    value: "full-access",
    title: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<Choice<ResponseStreamingMode>> = [
  {
    value: "turn",
    title: msg("After the turn"),
    description: msg("Show the answer when the agent finishes."),
  },
  {
    value: "paragraph",
    title: msg("Finished paragraphs"),
    description: msg("Show each paragraph or code block as it completes."),
  },
];

const SUBMODULE_CHOICES: ReadonlyArray<Choice<WorktreeSubmodules | null>> = [
  {
    value: null,
    title: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or initialize recursively."),
  },
  {
    value: "recursive",
    title: msg({ context: "initialize submodules recursively" })`Recursive`,
    description: msg("Initialize nested submodules too."),
  },
  {
    value: "top-level",
    title: msg("Top level only"),
    description: msg("Skip submodules declared inside other submodules."),
  },
  {
    value: "none",
    title: msg({ context: "do not initialize submodules" })`Skip`,
    description: msg("Leave submodules empty for a setup script."),
  },
];

/** Null reuses the method last picked on the device. */
const DEFAULT_MERGE_METHODS = [null, "merge", "squash", "rebase"] as const;

function AutoSettleDaysField(props: {
  readonly value: number;
  readonly disabled: boolean;
  readonly onValueChange: (value: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canDecrease = !props.disabled && props.value > MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS;
  const canIncrease = !props.disabled && props.value < MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS;
  const label = m(
    msg`${plural(
      { count: props.value },
      {
        one: part`${{ count: props.value }} day`,
        other: part`${{ count: props.value }} days`,
      },
    )}`,
  );
  const enterDays = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: m(msg("Days before auto-settle")),
      initialValue: String(props.value),
      confirmText: m(msg("Save")),
    });
    if (raw === undefined) return;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return;
    const clamped = clampAutoSettleDays(parsed);
    if (clamped !== props.value) props.onValueChange(clamped);
  };
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Pressable
        onPress={() => {
          if (canDecrease) props.onValueChange(clampAutoSettleDays(props.value - 1));
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canDecrease ? 1 : 0.4 }}
      >
        <Icon name="minus" size={14} color={theme.foreground} />
      </Pressable>
      <Pressable
        onPress={() => void enterDays()}
        layout={{
          minWidth: 72,
          height: 32,
          paddingLeft: 10,
          paddingRight: 10,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: theme.subtle, cornerRadius: 10, opacity: props.disabled ? 0.5 : 1 }}
      >
        <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
          {label}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => {
          if (canIncrease) props.onValueChange(clampAutoSettleDays(props.value + 1));
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canIncrease ? 1 : 0.4 }}
      >
        <Icon name="plus" size={14} color={theme.foreground} />
      </Pressable>
    </View>
  );
}

export function ServerSettingsScreen() {
  const { page } = useRoute().params as SettingsRoutes["ServerSettings"];
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const theme = useTheme();
  const m = useMessages();
  const settingsPage = useScopedSettingsTargets();
  const {
    selectedTargets,
    scopeConfigPending,
    projectGroups,
    selectedProject,
    projectSelected,
    targets,
    availability,
    write,
  } = settingsPage;
  const targetsKey = targets
    .map((target) => `${target.environmentId}:${target.projectId ?? ""}`)
    .join(",");
  const reference = targets[0] ?? null;
  /** The value where it can be changed, so a locked environment does not read as Mixed. */
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(availability([key]).targets, key);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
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

  // Older environments always use the T3 home folder.
  const offersLocation =
    page === "worktrees" &&
    !projectSelected &&
    targets.length > 0 &&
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
    void settingsPage.clear(PAGE_PROJECT_KEYS[page]);
  };

  const navBar = (
    <SettingsFilterBar
      {...(texts.changed
        ? {
            confirm: {
              label: m(msg("Save")),
              onPress: () => {
                dismissKeyboard();
                texts.save();
              },
            },
          }
        : {})}
      title={m(SERVER_SETTINGS_TITLES[page])}
    />
  );

  if (reference === null) {
    return (
      <View layout={{ flex: 1 }}>
        {navBar}
        <SaveTextsOnLeave key={targetsKey} save={texts.save} />
        <SettingsPage lazy>
          <Note>
            {scopeConfigPending
              ? m(msg("Loading…"))
              : projectSelected
                ? m(msg("Select a project with a checkout on a connected environment."))
                : m(msg("Connect an environment to change its settings."))}
          </Note>
        </SettingsPage>
      </View>
    );
  }

  const isMixed = (key: keyof ServerSettings) =>
    scopedSettingsAreMixed(availability([key]).targets, [key]);
  const lockNote = (...keys: ReadonlyArray<string>) => availability(keys).note;
  const disabledFor = (key: keyof ServerSettings) =>
    availability([key]).disabled ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey));

  const managedOrganizations = [
    ...new Set(
      targets.flatMap((target) => {
        const policy = target.environment.serverConfig.managedPolicy;
        return policy !== undefined && policy.lockedSettings.length > 0
          ? [policy.organization]
          : [];
      }),
    ),
  ];

  const mergeMethodLabel = (method: PullRequestMergeMethod | null) =>
    method === null ? m(msg("Last selected")) : m(MERGE_METHOD_LABELS[method]);

  const hasProjectOverrides =
    projectSelected &&
    PAGE_PROJECT_KEYS[page].some((key) => {
      const { targets: open, disabled } = availability([key]);
      return !disabled && open.some((target) => target.sources[key] === "project");
    });

  /** One setting with a few choices: its value, and a menu that explains each of them. */
  const choiceRow = <K extends keyof ServerSettings>(
    key: K,
    icon: string | undefined,
    label: string,
    options: ReadonlyArray<Choice<ServerSettings[K]>>,
  ) => {
    const selected = isMixed(key)
      ? undefined
      : options.find((option) => option.value === availability([key]).targets[0]?.settings[key]);
    const offered = options.filter((option) => option.value !== null || !projectSelected);
    const value = selected
      ? m(selected.title)
      : m(msg({ context: "values differ across targets" })`Mixed`);
    return (
      <ValueRow
        {...(icon === undefined ? {} : { icon })}
        label={label}
        value={value}
        chevron="down"
        disabled={disabledFor(key)}
        menu={
          <MenuOverlay
            accessibilityTitle={`${label}, ${value}`}
            items={offered.map((option) => {
              // A policy can allow only some of the modes, on some of the environments.
              const { disabled, note } = availability({
                [key]: option.value,
              } as ServerSettingsPatch);
              return {
                id: String(option.value),
                title: m(option.title),
                subtitle:
                  note === undefined || note === lockNote(key) ? m(option.description) : note,
                group: "",
                on: option === selected,
                disabled,
              };
            })}
            onSelect={(id) => {
              const option = offered.find((candidate) => String(candidate.value) === id);
              if (option) void write({ [key]: option.value } as ServerSettingsPatch);
            }}
          />
        }
      />
    );
  };

  const modelRow = (setting: ModelSettingKey, icon: string, label: string) => (
    <ModelSettingRow
      icon={icon}
      setting={setting}
      label={label}
      page={settingsPage}
      disabled={disabledFor(setting)}
    />
  );
  const textRow = (setting: TextSettingKey, icon: string) => (
    <ValueRow
      icon={icon}
      label={m(TEXT_SETTINGS[setting].title)}
      value={textSettingValue(targets, setting, m)}
      chevron="right"
      disabled={disabledFor(setting)}
      onPress={() => navigation.push("TextSetting", { setting })}
    />
  );

  const firstTarget = selectedTargets[0] ?? null;
  // Rows name the environments they can't change while there are others that they can.
  const readOnly = targets.every((target) => !settingsPage.canWrite(target.environmentId))
    ? reference
    : undefined;

  return (
    <View layout={{ flex: 1 }}>
      {navBar}
      <SaveTextsOnLeave key={targetsKey} save={texts.save} />
      <SettingsPage lazy>
        {readOnly === undefined ? null : (
          <Note>
            {m(
              msg`This connection can view ${{ environment: readOnly.environment.label }}'s settings but can't change them.`,
            )}
          </Note>
        )}
        {managedOrganizations.length > 0 ? (
          <Note>
            {m(
              msg`Some settings are managed by ${{ organizations: managedOrganizations.join(", ") }} and cannot be changed here.`,
            )}
          </Note>
        ) : null}
        {projectSelected ? (
          <GroupedSection title={m(msg("Project"))}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                minHeight: 52,
                paddingLeft: 18,
                paddingRight: 18,
                paddingTop: 10,
                paddingBottom: 10,
              }}
            >
              <Text fontSize={16} color={theme.foreground} numberOfLines={2} layout={{ flex: 1 }}>
                {selectedProject?.label ?? m(msg("Unavailable project"))}
              </Text>
              {hasProjectOverrides ? (
                <Button
                  label={m(msg("Use defaults"))}
                  tone="text"
                  onPress={clearProjectOverrides}
                />
              ) : null}
            </View>
          </GroupedSection>
        ) : null}

        {page === "threads" ? (
          <>
            <GroupedSection
              separated
              title={m(msg("New threads"))}
              {...footerOf(
                lockNote(
                  "defaultModelSelection",
                  "fallbackModelSelection",
                  "defaultThreadEnvMode",
                  "defaultRuntimeMode",
                ) ??
                  (projectSelected
                    ? undefined
                    : m(msg("The fallback is used when the model's provider is out of usage."))),
              )}
            >
              {modelRow("defaultModelSelection", "brain", m(msg("Model")))}
              {projectSelected
                ? null
                : modelRow(
                    "fallbackModelSelection",
                    "arrow.triangle.2.circlepath",
                    m(msg("Fallback model")),
                  )}
              {choiceRow("defaultThreadEnvMode", "folder", m(msg("Workspace")), WORKSPACE_CHOICES)}
              {choiceRow(
                "defaultRuntimeMode",
                "exclamationmark.shield",
                m(msg("Permissions")),
                RUNTIME_MODE_CHOICES,
              )}
            </GroupedSection>
            <GroupedSection
              separated
              title={m(msg("Agents"))}
              {...footerOf(
                [
                  projectSelected
                    ? undefined
                    : m(msg("Each suggested prompt costs an extra request on your plan.")),
                  lockNote("responseStreamingMode"),
                ]
                  .filter(Boolean)
                  .join(" ") || undefined,
              )}
            >
              {choiceRow(
                "responseStreamingMode",
                "text.alignleft",
                m(msg({ context: "when an agent's answer appears" })`Streaming`),
                STREAMING_CHOICES,
              )}
              {projectSelected ? null : (
                <SettingSwitch
                  page={settingsPage}
                  setting="promptSuggestionsEnabled"
                  icon="text.bubble"
                  title={m(msg("Suggest next prompt"))}
                  description={m(msg("After each turn"))}
                />
              )}
              <SettingSwitch
                page={settingsPage}
                setting="enableAgentBrowserAccess"
                icon="globe"
                title={m(msg("Agent browser access"))}
                description={m(msg("Let agents use the browser"))}
              />
            </GroupedSection>
            {projectSelected ? null : (
              <SettingsJumpTarget title={m(msg("Resume threads"))}>
                <SettingsJumpTarget title={m(msg("Snooze threads"))}>
                  <UsageLimitsSection page={settingsPage} />
                </SettingsJumpTarget>
              </SettingsJumpTarget>
            )}
            <SettingsJumpTarget title={m(msg("Merged threads"))}>
              <SettingsJumpTarget title={m(msg("Inactive threads"))}>
                <SettingsJumpTarget title={m(msg("Keep threads with a PR"))}>
                  <AutoSettleSection page={settingsPage} />
                </SettingsJumpTarget>
              </SettingsJumpTarget>
            </SettingsJumpTarget>
            <GroupedSection
              separated
              title={m(msg("Text generation"))}
              {...footerOf(lockNote("textGenerationModelSelection", "threadTitleInstructions"))}
            >
              {modelRow("textGenerationModelSelection", "brain", m(msg("Model")))}
              {textRow("threadTitleInstructions", "textformat")}
            </GroupedSection>
            {projectSelected ? null : (
              <GroupedSection
                title={m(msg("New projects"))}
                {...footerOf(lockNote("addProjectBaseDirectory"))}
              >
                {textRow("addProjectBaseDirectory", "folder")}
              </GroupedSection>
            )}
          </>
        ) : null}

        {rememberedApprovals.length > 0 ? (
          <GroupedSection>
            <GroupedRow
              icon="wrench.and.screwdriver"
              title={m(T3_TOOLS_TITLE)}
              detail={m(alwaysAllowedCount(rememberedApprovals.length))}
              accessory={
                <Icon
                  name={approvalsOpen ? "chevron.down" : "chevron.right"}
                  size={14}
                  color={theme.chevron}
                />
              }
              onPress={() => setApprovalsOpen(!approvalsOpen)}
            />
            {approvalsOpen
              ? rememberedApprovals.map((entry) => {
                  const { approval, environmentId, detail } = entry;
                  return (
                    <GroupedRow
                      key={JSON.stringify([environmentId, codexMcpToolApprovalKey(approval)])}
                      title={approval.tool}
                      subtitle={detail}
                      accessory={
                        <Button
                          label={m(msg("Revoke"))}
                          tone="secondary"
                          disabled={!settingsPage.canWrite(environmentId)}
                          onPress={() => revokeApprovals([entry])}
                        />
                      }
                    />
                  );
                })
              : null}
            {approvalsOpen ? (
              <GroupedRow
                title={m(msg("Reset all"))}
                tint={theme.danger}
                disabled={
                  !rememberedApprovals.every(({ environmentId }) =>
                    settingsPage.canWrite(environmentId),
                  )
                }
                onPress={() => revokeApprovals(rememberedApprovals)}
              />
            ) : null}
          </GroupedSection>
        ) : null}

        {page === "source-control" ? (
          <>
            {projectSelected ? null : <SourceControlProviderList environments={selectedTargets} />}
            {!projectSelected &&
            firstTarget?.serverConfig.environment.capabilities.issues === true ? (
              <IssueTrackerSection target={firstTarget} />
            ) : null}
            {projectSelected ? (
              <ProjectAccountSection
                targets={targets}
                disabled={availability(["sourceControlHosts"]).disabled}
              />
            ) : null}
            <SourceControlWritingSections
              disabledFor={disabledFor}
              lockNote={lockNote}
              page={settingsPage}
            />
            <GroupedSection
              separated
              title={m(msg("Merging"))}
              footer={
                lockNote("pullRequestMergeMethod") ??
                m(msg("Human co-authors stay. Merge queues and stack merges keep the credits."))
              }
            >
              <ValueRow
                icon="arrow.triangle.merge"
                label={m(msg({ context: "how a pull request is merged" })`Method`)}
                value={
                  isMixed("pullRequestMergeMethod")
                    ? m(msg({ context: "values differ across targets" })`Mixed`)
                    : mergeMethodLabel(uniform("pullRequestMergeMethod"))
                }
                chevron="down"
                disabled={disabledFor("pullRequestMergeMethod")}
                menu={
                  <MenuOverlay
                    items={DEFAULT_MERGE_METHODS.map((method) => ({
                      id: method ?? "last",
                      title: mergeMethodLabel(method),
                      group: "",
                      on:
                        !isMixed("pullRequestMergeMethod") &&
                        uniform("pullRequestMergeMethod") === method,
                    }))}
                    onSelect={(id) => {
                      const method = DEFAULT_MERGE_METHODS.find(
                        (entry) => (entry ?? "last") === id,
                      );
                      if (method !== undefined) void write({ pullRequestMergeMethod: method });
                    }}
                  />
                }
              />
              <SettingSwitch
                page={settingsPage}
                setting="removeAgentCreditsOnMerge"
                icon="person.fill.xmark"
                title={m(msg("Remove agent credits"))}
                description={m(msg("When merging pull requests"))}
              />
            </GroupedSection>
            <GroupedSection title={m(msg("Default branch"))}>
              <SettingSwitch
                page={settingsPage}
                setting="defaultAutoPull"
                icon="arrow.down.circle"
                title={m(msg("Automatically pull"))}
                description={m(msg("Only without local changes"))}
              />
            </GroupedSection>
            {projectSelected ? null : (
              <GroupedSection title={m(msg("Clones"))}>
                <SettingSwitch
                  page={settingsPage}
                  setting="ghqCloneLayout"
                  icon="folder"
                  title={m(msg("Clone into host folders"))}
                  description={m(msg`Like ${{ path: "github.com/owner/repo" }}`)}
                />
              </GroupedSection>
            )}
            {projectSelected ? null : <VersionControlSection environments={selectedTargets} />}
          </>
        ) : null}

        {page === "worktrees" ? (
          <>
            <GroupedSection
              title={m(msg("New worktrees"))}
              footer={m(msg("Uses your local branch if the remote one is missing."))}
            >
              <SettingSwitch
                page={settingsPage}
                setting="newWorktreesStartFromOrigin"
                icon="arrow.triangle.branch"
                title={m(msg("Start from remote"))}
                description={m(msg("Use the latest remote commit"))}
              />
            </GroupedSection>
            <GroupedSection
              separated
              {...footerOf(
                lockNote("worktreeSubmodules", ...(offersLocation ? ["worktreesDirectory"] : [])) ??
                  (offersLocation
                    ? m(msg("A new location does not move existing worktrees."))
                    : undefined),
              )}
            >
              {choiceRow("worktreeSubmodules", undefined, m(msg("Submodules")), SUBMODULE_CHOICES)}
              {offersLocation ? (
                <WorktreeLocationRow
                  field={texts.field("worktreesDirectory")}
                  disabled={disabledFor("worktreesDirectory")}
                />
              ) : null}
            </GroupedSection>
            <BranchNamesSection
              mode={uniform("branchNamingMode")}
              texts={texts}
              managed={lockNote("branchNamingMode", "branchNamePrefix", "branchNameInstructions")}
              disabled={{
                prefix: disabledFor("branchNamePrefix"),
                instructions: disabledFor("branchNameInstructions"),
              }}
            >
              {choiceRow(
                "branchNamingMode",
                undefined,
                m(msg({ context: "how branch names are made" })`Naming`),
                BRANCH_NAMING_CHOICES,
              )}
            </BranchNamesSection>
            <WorktreeCleanupSection page={settingsPage} />
          </>
        ) : null}

        {page === "maintenance" ? (
          <>
            {projectSelected ? null : (
              <DatabaseStorageNotice
                targets={selectedTargets.filter(
                  (target) => target.serverConfig.environment.capabilities.databaseStorage === true,
                )}
              />
            )}
            {projectSelected ? null : (
              <GroupedSection title={m(msg("Manage environments"))}>
                {selectedTargets.map((target) => (
                  <GroupedRow
                    key={target.environmentId}
                    icon="server.rack"
                    title={target.label}
                    chevron
                    onPress={() =>
                      navigation.push("Environment", { environmentId: target.environmentId })
                    }
                  />
                ))}
              </GroupedSection>
            )}
            <GroupedSection separated title={m(msg("Updates"))}>
              <SettingSwitch
                page={settingsPage}
                setting="enableProviderUpdateChecks"
                icon="arrow.clockwise"
                title={m(msg("Check provider updates"))}
                description={m(msg("Also finds new models"))}
              />
              <SettingSwitch
                page={settingsPage}
                setting="continueThreadsAfterServerUpdate"
                icon="arrow.uturn.forward"
                title={m(msg("Continue after restart"))}
                description={m(msg("Resumes interrupted threads"))}
              />
              <SettingSwitch
                page={settingsPage}
                setting="keepAwakeWhileAgentsWork"
                icon="bolt.circle"
                title={m(msg("Keep computer awake"))}
                description={m(msg("While agents work, lid open"))}
              />
            </GroupedSection>
            {projectSelected ? null : (
              <>
                <BackgroundActivitySection page={settingsPage} />
                <StorageCleanupSections page={settingsPage} />
                <AgentFeedbackSection page={settingsPage} />
              </>
            )}
          </>
        ) : null}

        <SettingSourcesRow page={page} />
      </SettingsPage>
    </View>
  );
}

const footerOf = (footer: string | undefined) => (footer === undefined ? {} : { footer });

interface AutoSettleProps {
  readonly page: ScopedSettings;
}

function UsageLimitsSection({ page }: AutoSettleProps) {
  const m = useMessages();
  return (
    <GroupedSection
      separated
      title={m(msg("Usage limits"))}
      footer={m(
        msg(
          "Snoozed threads continue only if resuming is on. You can cancel a resume in its thread.",
        ),
      )}
    >
      <SettingSwitch
        page={page}
        setting="autoResumeLimitedThreads"
        icon="clock"
        title={m(msg("Resume threads"))}
        description={m(msg("When their limits reset"))}
      />
      <SettingSwitch
        page={page}
        setting="snoozeLimitedThreads"
        icon="alarm"
        title={m(msg("Snooze threads"))}
        description={m(msg("Until their limits reset"))}
      />
    </GroupedSection>
  );
}

function AutoSettleSection({ page }: AutoSettleProps) {
  const m = useMessages();
  const { targets } = page;
  const { days, onEverywhere } = autoSettleDays(targets, page);
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    targets.some(({ settings }) => settings.sidebarAutoSettleAfterDays !== null) &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.threadAutoSettlementScope === true,
    );
  return (
    <GroupedSection separated title={m(msg("Auto-settle"))}>
      <SettingSwitch
        page={page}
        setting="sidebarAutoSettleOnMerge"
        icon="arrow.triangle.merge"
        title={m(msg("Merged threads"))}
        description={m(msg("When the pull request merges"))}
      />
      <SettingSwitch
        page={page}
        setting="sidebarAutoSettleAfterDays"
        icon="clock"
        title={m(msg("Inactive threads"))}
        description={m(msg("After days without activity"))}
        isOn={(settings) => settings.sidebarAutoSettleAfterDays !== null}
        patch={(on) => ({ sidebarAutoSettleAfterDays: on ? days : null })}
      />
      {onEverywhere ? <InactiveDaysRow page={page} /> : null}
      {offersKeepPullRequests ? (
        <SettingSwitch
          page={page}
          setting="sidebarAutoSettleKeepPullRequests"
          icon="arrow.triangle.pull"
          title={m(msg("Keep threads with a PR"))}
          description={m(msg("Until it merges or closes"))}
        />
      ) : null}
    </GroupedSection>
  );
}

function InactiveDaysRow({ page }: AutoSettleProps) {
  const m = useMessages();
  const theme = useTheme();
  const { days, inUse, disabled } = autoSettleDays(page.targets, page);
  const write = (value: number) => void page.write({ sidebarAutoSettleAfterDays: value });
  const title = m(msg("Inactive days"));
  if (inUse.length > 1) {
    const mixed = m(msg("Mixed"));
    return (
      <ValueRow
        indented
        label={title}
        value={mixed}
        chevron="down"
        disabled={disabled}
        menu={
          <MenuOverlay
            accessibilityTitle={`${title}, ${mixed}`}
            items={inUse.map((count) => ({
              id: String(count),
              title: m(
                msg`${plural(
                  { count },
                  { one: part`${{ count }} day`, other: part`${{ count }} days` },
                )}`,
              ),
              group: "",
              on: false,
            }))}
            onSelect={(id) => write(Number(id))}
          />
        }
      />
    );
  }
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 54,
        paddingRight: 18,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <Text fontSize={17} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
        {title}
      </Text>
      <AutoSettleDaysField value={days} disabled={disabled} onValueChange={write} />
    </View>
  );
}
