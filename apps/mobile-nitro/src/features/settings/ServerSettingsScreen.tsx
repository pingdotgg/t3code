import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
} from "@t3tools/client-runtime/state/shared-settings";
import { toAsciiDecimal } from "@t3tools/client-runtime/ascii-digits";
import type { ModelSettingKey } from "@t3tools/client-runtime/settings-models";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { autoSettleDays } from "@t3tools/client-runtime/setting-switch";
import {
  clampAutoSettleDays,
  planEnvironmentPatches,
  uniformMobileSetting,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  TEXT_SETTINGS,
  type TextSettingKey,
  textSettingValue,
} from "@t3tools/client-runtime/settings-text";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type AgentFeedbackMode,
  type ProjectScopedServerSettingKey,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  codexMcpToolApprovalKey,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
} from "@t3tools/contracts/settings";
import { msg, part, plural, type Msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { ServerSettingsPage, SettingsRoutes } from "../../routes.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, prompt } from "../../ui/uikit.ts";
import { MERGE_METHOD_LABELS } from "../pull-requests/pullRequestPresentation.ts";
import { ChoiceMenuRow, Note, SETTINGS_SECTION_GAP, SettingsPage, ValueRow } from "./controls.tsx";
import { type SettingsTarget, SettingsFilterBar } from "./EnvironmentPicker.tsx";
import { ModelSettingRow } from "./ModelSettingRow.tsx";
import { ProjectAccountSection } from "./SourceControlAccounts.tsx";
import { VersionControlSection } from "./VersionControlSection.tsx";
import { DatabaseStorageNotice } from "./DatabaseStorageNotice.tsx";
import { saveEnvironmentSetting, saveSettings } from "./settingsWrites.ts";
import { SettingSwitch } from "./SettingSwitch.tsx";
import { SourceControlWritingSections } from "./SourceControlWriting.tsx";
import { type ScopedSettings, useScopedSettingsTargets } from "./useScopedSettingsTargets.ts";
import { SourceControlProviderList } from "./SourceControlProviderList.tsx";
import { IssueTrackerList } from "./IssueTrackerList.tsx";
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
    "defaultWorktreeBaseBranch",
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

/** "last" reuses the method last picked on the device. */
const MERGE_METHOD_CHOICES: ReadonlyArray<{
  readonly id: PullRequestMergeMethod | "last";
  readonly title: string | Msg;
}> = [
  { id: "last", title: msg("Last selected") },
  { id: "merge", title: MERGE_METHOD_LABELS.merge },
  { id: "squash", title: MERGE_METHOD_LABELS.squash },
  { id: "rebase", title: MERGE_METHOD_LABELS.rebase },
];

type BooleanSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends boolean ? K : never;
}[keyof ServerSettings];

const dayCount = (count: number) =>
  msg`${plural({ count }, { one: part`${{ count }} day`, other: part`${{ count }} days` })}`;

function AutoSettleDaysField(props: {
  readonly value: number;
  readonly disabled: boolean;
  readonly onValueChange: (value: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canDecrease = !props.disabled && props.value > MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS;
  const canIncrease = !props.disabled && props.value < MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS;
  const label = m(dayCount(props.value));
  const enterDays = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: m(msg("Days before auto-settle")),
      initialValue: String(props.value),
      confirmText: m(msg("Save")),
    });
    if (raw === undefined) return;
    const parsed = Number(toAsciiDecimal(raw));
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
    access,
    availability,
    projectGroups,
    projectSelected,
    scopeConfigPending,
    selectedProject,
    selectedTargets,
    targets,
    write,
  } = settingsPage;
  const targetsKey = targets
    .map((target) => `${target.environmentId}:${target.projectId ?? ""}`)
    .join(",");
  const reference = targets[0] ?? null;
  const canWrite = targets.some(({ environmentId }) => access.canWrite(environmentId));
  const disabledFor = (key: string) => availability([key]).disabled;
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
  const offersFastCheckout =
    page === "worktrees" &&
    !projectSelected &&
    targets.length > 0 &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.fastWorktreeCheckout === true,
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

  const mergeMethod = availability(["pullRequestMergeMethod"]);
  const baseBranch = availability(["defaultWorktreeBaseBranch"]);
  const baseBranchLabel = scopedSettingsAreMixed(baseBranch.targets, ["defaultWorktreeBaseBranch"])
    ? m(msg({ context: "values differ across targets" })`Mixed`)
    : (baseBranch.targets[0]?.settings.defaultWorktreeBaseBranch ?? m(msg("Automatic")));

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
    const { targets: shown, disabled, note: skipped } = availability([key]);
    const mixed = scopedSettingsAreMixed(shown, [key]);
    const value = shown[0]?.settings[key];
    const offered = options.filter((option) => option.value !== null || !projectSelected);
    return (
      <ChoiceMenuRow
        {...(icon === undefined ? {} : { icon })}
        label={label}
        options={offered.map((option) => {
          const change = availability({ [key]: option.value } as ServerSettingsPatch);
          // The row already says what holds for every choice.
          const note = change.note === skipped ? undefined : change.note;
          return {
            ...option,
            ...(note === undefined || change.disabled ? {} : { description: note }),
            id: String(option.value),
            denied: change.disabled ? note : undefined,
          };
        })}
        selected={mixed ? null : String(value)}
        unselected={m(
          (mixed ? undefined : options.find((option) => option.value === value)?.title) ??
            msg({ context: "values differ across targets" })`Mixed`,
        )}
        disabled={disabled}
        {...(skipped === undefined ? {} : { line: skipped })}
        onSelect={(id) => {
          const option = offered.find(({ value }) => String(value) === id);
          if (option) void write({ [key]: option.value } as ServerSettingsPatch);
        }}
      />
    );
  };

  const switchRow = (
    setting: BooleanSettingKey,
    icon: string,
    title: string,
    description: string,
  ) => (
    <SettingSwitch
      page={settingsPage}
      setting={setting}
      icon={icon}
      title={title}
      description={description}
    />
  );

  const modelRow = (setting: ModelSettingKey, icon: string, label: string) => (
    <ModelSettingRow icon={icon} setting={setting} label={label} page={settingsPage} />
  );
  const textRow = (setting: TextSettingKey, icon: string) => {
    const { targets: shown, disabled, note } = availability([setting]);
    return (
      <ValueRow
        icon={icon}
        label={m(TEXT_SETTINGS[setting].title)}
        value={textSettingValue(shown, setting, m)}
        chevron="right"
        disabled={disabled}
        {...(note === undefined ? {} : { line: note })}
        onPress={() => navigation.push("TextSetting", { setting })}
      />
    );
  };

  const inactive = availability(["sidebarAutoSettleAfterDays"]);
  const { days, inUse, onEverywhere } = autoSettleDays(inactive.targets);
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    inUse.length > 0 &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.threadAutoSettlementScope === true,
    );

  return (
    <View layout={{ flex: 1 }}>
      {navBar}
      <SaveTextsOnLeave key={targetsKey} save={texts.save} />
      <SettingsPage lazy>
        {canWrite ? null : (
          <Note>
            {m(
              msg`This connection can view ${{ environment: reference.environment.label }}'s settings but can't change them.`,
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
                // Leaves room for the button, so the page doesn't move when it appears.
                paddingTop: 4,
                paddingBottom: 4,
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
                projectSelected
                  ? undefined
                  : m(msg("The fallback is used when the model's provider is out of usage.")),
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
                projectSelected
                  ? undefined
                  : m(msg("Each suggested prompt costs an extra request on your plan.")),
              )}
            >
              {choiceRow(
                "responseStreamingMode",
                "text.alignleft",
                m(msg({ context: "when an agent's answer appears" })`Streaming`),
                STREAMING_CHOICES,
              )}
              {projectSelected
                ? null
                : switchRow(
                    "promptSuggestionsEnabled",
                    "text.bubble",
                    m(msg("Suggest next prompt")),
                    m(msg("After each turn")),
                  )}
              {switchRow(
                "enableAgentBrowserAccess",
                "globe",
                m(msg("Agent browser access")),
                m(msg("Let agents use the browser")),
              )}
            </GroupedSection>
            {projectSelected ? null : (
              <GroupedSection
                separated
                title={m(msg("Usage limits"))}
                footer={m(
                  msg(
                    "Snoozed threads continue only if resuming is on. You can cancel a resume in its thread.",
                  ),
                )}
              >
                {switchRow(
                  "autoResumeLimitedThreads",
                  "clock",
                  m(msg("Resume threads")),
                  m(msg("When their limits reset")),
                )}
                {switchRow(
                  "snoozeLimitedThreads",
                  "alarm",
                  m(msg("Snooze threads")),
                  m(msg("Until their limits reset")),
                )}
              </GroupedSection>
            )}
            <GroupedSection separated title={m(msg("Auto-settle"))}>
              {switchRow(
                "sidebarAutoSettleOnMerge",
                "arrow.triangle.merge",
                m(msg("Merged threads")),
                m(msg("When the pull request merges")),
              )}
              <SettingSwitch
                page={settingsPage}
                setting="sidebarAutoSettleAfterDays"
                isOn={(settings) => settings.sidebarAutoSettleAfterDays !== null}
                patch={(on) => ({ sidebarAutoSettleAfterDays: on ? days : null })}
                icon="clock"
                title={m(msg("Inactive threads"))}
                description={m(msg("After days without activity"))}
              />
              {onEverywhere ? <InactiveDaysRow page={settingsPage} /> : null}
              {offersKeepPullRequests
                ? switchRow(
                    "sidebarAutoSettleKeepPullRequests",
                    "arrow.triangle.pull",
                    m(msg("Keep threads with a PR")),
                    m(msg("Until it merges or closes")),
                  )
                : null}
            </GroupedSection>
            <GroupedSection separated title={m(msg("Text generation"))}>
              {modelRow("textGenerationModelSelection", "brain", m(msg("Model")))}
              {textRow("threadTitleInstructions", "textformat")}
            </GroupedSection>
            {projectSelected ? null : (
              <GroupedSection title={m(msg("New projects"))}>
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
                          disabled={!access.canWrite(environmentId)}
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
                  !rememberedApprovals.every(({ environmentId }) => access.canWrite(environmentId))
                }
                onPress={() => revokeApprovals(rememberedApprovals)}
              />
            ) : null}
          </GroupedSection>
        ) : null}

        {page === "source-control" ? (
          <>
            {projectSelected ? null : <SourceControlProviderList environments={selectedTargets} />}
            {projectSelected ? null : <IssueTrackerList environments={selectedTargets} />}
            {projectSelected ? <ProjectAccountSection page={settingsPage} /> : null}
            <SourceControlWritingSections disabledFor={disabledFor} page={settingsPage} />
            <GroupedSection
              separated
              title={m(msg("Merging"))}
              footer={m(
                msg("Human co-authors stay. Merge queues and stack merges keep the credits."),
              )}
            >
              <ChoiceMenuRow
                icon="arrow.triangle.merge"
                label={m(msg({ context: "how a pull request is merged" })`Method`)}
                options={MERGE_METHOD_CHOICES}
                selected={
                  scopedSettingsAreMixed(mergeMethod.targets, ["pullRequestMergeMethod"])
                    ? null
                    : (mergeMethod.targets[0]?.settings.pullRequestMergeMethod ?? "last")
                }
                unselected={m(msg({ context: "values differ across targets" })`Mixed`)}
                disabled={mergeMethod.disabled}
                {...(mergeMethod.note === undefined ? {} : { line: mergeMethod.note })}
                onSelect={(id) => void write({ pullRequestMergeMethod: id === "last" ? null : id })}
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
              separated
              title={m(msg("New worktrees"))}
              footer={m(msg("Uses your local branch if the remote one is missing."))}
            >
              <GroupedRow
                icon="arrow.triangle.branch"
                title={m(msg("Default base branch"))}
                {...(!projectSelected
                  ? {
                      subtitle: m(
                        msg("Choose a project to set its starting branch for new worktrees."),
                      ),
                    }
                  : baseBranch.note === undefined
                    ? { subtitle: baseBranchLabel }
                    : { subtitle: baseBranch.note, detail: baseBranchLabel })}
                disabled={projectSelected && baseBranch.disabled}
                chevron
                onPress={() => navigation.push("WorktreeBranch")}
              />
              {switchRow(
                "newWorktreesStartFromOrigin",
                "arrow.triangle.branch",
                m(msg("Start from remote")),
                m(msg("Use the latest remote commit")),
              )}
            </GroupedSection>
            <GroupedSection
              separated
              {...footerOf(
                offersLocation
                  ? m(msg("A new location does not move existing worktrees."))
                  : undefined,
              )}
            >
              {choiceRow("worktreeSubmodules", undefined, m(msg("Submodules")), SUBMODULE_CHOICES)}
              {offersLocation ? (
                <WorktreeLocationRow
                  field={texts.field("worktreesDirectory")}
                  page={settingsPage}
                />
              ) : null}
            </GroupedSection>
            {offersFastCheckout ? (
              <GroupedSection
                footer={m(
                  msg(
                    "Speed up new worktrees by caching on macOS or preparing them while you type.",
                  ),
                )}
              >
                <SettingSwitch
                  page={settingsPage}
                  setting="fastWorktreeCheckout"
                  icon="bolt.circle"
                  title={m(msg("Fast worktree checkout"))}
                />
              </GroupedSection>
            ) : null}
            <BranchNamesSection
              mode={uniform("branchNamingMode")}
              texts={texts}
              page={settingsPage}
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
          <MaintenanceSections
            page={settingsPage}
            onOpenEnvironment={(environmentId) => navigation.push("Environment", { environmentId })}
          />
        ) : null}
      </SettingsPage>
    </View>
  );
}

const footerOf = (footer: string | undefined) => (footer === undefined ? {} : { footer });

/** The count of inactive days, or a menu of the counts in use while they differ. */
function InactiveDaysRow({ page }: { readonly page: ScopedSettings }) {
  const m = useMessages();
  const theme = useTheme();
  const { targets, disabled, note } = page.availability(["sidebarAutoSettleAfterDays"]);
  const { days, inUse } = autoSettleDays(targets);
  const write = (value: number) => void page.write({ sidebarAutoSettleAfterDays: value });
  const title = m(msg("Inactive days"));
  if (inUse.length > 1) {
    return (
      <ChoiceMenuRow
        indented
        label={title}
        options={inUse.map(({ count, setOn }) => ({
          id: String(count),
          title: dayCount(count),
          description: setOn,
        }))}
        selected={null}
        unselected={m(msg({ context: "values differ across targets" })`Mixed`)}
        disabled={disabled}
        {...(note === undefined ? {} : { line: note })}
        onSelect={(id) => write(Number(id))}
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
        // As tall as the menu row it takes turns with, so picking a count moves nothing.
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={1}>
          {title}
        </Text>
        {note === undefined ? null : (
          <Text fontSize={14} color={theme.muted} numberOfLines={1} ellipsizeMode="tail">
            {note}
          </Text>
        )}
      </View>
      <AutoSettleDaysField value={days} disabled={disabled} onValueChange={write} />
    </View>
  );
}

function MaintenanceSections(props: {
  readonly page: ScopedSettings;
  readonly onOpenEnvironment: (environmentId: SettingsTarget["environmentId"]) => void;
}) {
  const { page } = props;
  const { projectSelected, selectedTargets } = page;
  const m = useMessages();
  const symbolOf = useEnvironmentSymbol();
  const feedback = projectSelected
    ? []
    : selectedTargets.filter(
        (entry) => entry.serverConfig.environment.capabilities.agentFeedback === true,
      );
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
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
              icon={symbolOf(target.environmentId)}
              title={target.label}
              detail={m(msg("Server and provider updates"))}
              chevron
              onPress={() => props.onOpenEnvironment(target.environmentId)}
            />
          ))}
        </GroupedSection>
      )}
      <GroupedSection separated title={m(msg("Updates"))}>
        <SettingSwitch
          page={page}
          setting="enableProviderUpdateChecks"
          icon="arrow.clockwise"
          title={m(msg("Check provider updates"))}
          description={m(msg("Also updates model lists"))}
        />
        <SettingSwitch
          page={page}
          setting="continueThreadsAfterServerUpdate"
          icon="arrow.uturn.forward"
          title={m(msg("Continue after restart"))}
          description={m(msg("Resume interrupted threads"))}
        />
        <SettingSwitch
          page={page}
          setting="keepAwakeWhileAgentsWork"
          icon="bolt.circle"
          title={m(msg("Keep awake"))}
          description={m(msg("While agents work"))}
        />
      </GroupedSection>
      {feedback.map((entry) => (
        <AgentFeedbackSection
          key={`feedback:${entry.environmentId}`}
          environment={entry}
          single={selectedTargets.length === 1}
        />
      ))}
      {feedback.length === 0 ? null : (
        <Note key="feedback-note">
          {m(
            msg(
              "Reports go to the T3 team. A report you ask for is shown to you first in a card, with an outline of recent turns. Turn on Include the conversation there to add the messages of the turns the report is about.",
            ),
          )}
        </Note>
      )}
    </View>
  );
}

const AGENT_FEEDBACK_CHOICES: ReadonlyArray<{
  readonly mode: AgentFeedbackMode;
  readonly title: string;
  readonly description: string;
}> = [
  { mode: "off", title: msg("Off"), description: msg("Agents send no feedback to the T3 team.") },
  {
    mode: "on-request",
    title: msg("When I ask"),
    description: msg("When you ask, you see a short report and send it if you approve."),
  },
  {
    mode: "auto",
    title: msg("Automatic"),
    description: msg("Agents also report T3 Code problems they hit on their own."),
  },
];

function AgentFeedbackSection(props: {
  readonly environment: SettingsTarget;
  readonly single: boolean;
}) {
  const { environment } = props;
  const m = useMessages();
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.serverConfig.managedPolicy;
  const managed = isManagedSettingPath(policy, "agentFeedback");
  const mode = environment.serverConfig.settings.agentFeedback.mode;
  return (
    <GroupedSection
      {...(props.single ? {} : { title: environment.label })}
      {...(managed
        ? { footer: m(msg`Managed by ${{ organization: policy?.organization }}.`) }
        : {})}
    >
      <ChoiceMenuRow
        label={m(msg("Agent feedback"))}
        options={AGENT_FEEDBACK_CHOICES.map(({ mode: id, ...choice }) => ({ id, ...choice }))}
        selected={mode}
        disabled={managed || !writable}
        onSelect={(chosen) =>
          void saveEnvironmentSetting(environment, { agentFeedback: { mode: chosen } })
        }
      />
    </GroupedSection>
  );
}
