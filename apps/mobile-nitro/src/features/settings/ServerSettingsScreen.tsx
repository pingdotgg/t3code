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
  supportsSharedSettingsSync,
} from "@t3tools/client-runtime/state/shared-settings";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import type { ModelSettingKey } from "@t3tools/client-runtime/settings-models";
import {
  TEXT_SETTINGS,
  type TextSettingKey,
  textSettingValue,
} from "@t3tools/client-runtime/settings-text";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { allowedSettingChanges, autoSettleDays } from "@t3tools/client-runtime/setting-switch";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
import { useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { ServerSettingsPage, SettingsRoutes } from "../../routes.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard, prompt } from "../../ui/uikit.ts";
import { Note, SettingsPage, ValueRow, SettingsJumpTarget } from "./controls.tsx";
import { MERGE_METHOD_LABELS } from "../pull-requests/pullRequestPresentation.ts";
import {
  type SettingsTarget,
  SettingsFilterBar,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";
import { ModelSettingRow } from "./ModelSettingRow.tsx";
import {
  clampAutoSettleDays,
  managedSettingReason,
  planMobileScopedSettingsClear,
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
  uniformMobileSetting,
} from "./scopedServerSettings.ts";
import { DatabaseStorageNotice } from "./DatabaseStorageNotice.tsx";
import { saveSettingsWrites } from "./settingsWrites.ts";
import { SourceControlWritingSections } from "./SourceControlWriting.tsx";
import { SettingSourcesRow } from "./SettingSourcesScreen.tsx";
import { ProjectAccountSection } from "./SourceControlAccounts.tsx";
import { VersionControlSection } from "./VersionControlSection.tsx";
import { SourceControlProviderList } from "./SourceControlProviderList.tsx";
import { IssueTrackerSection } from "./SourceControlScreens.tsx";
import { SettingSwitch, type SettingsPageWrites, usePicked } from "./SettingSwitch.tsx";
import { useWorktreeTexts } from "./useWorktreeTexts.ts";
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
  const { selectedTargets, scopeConfigPending, projectGroups, selectedProjectKey } =
    useSettingsScopeFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectSelected = selectedProjectKey !== null;
  const projectMembers = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const targets = resolveMobileSettingsTargets(selectedTargets, projectMembers);
  const targetsKey = targets
    .map((target) => `${target.environment.environmentId}:${target.projectId ?? ""}`)
    .join(",");

  const [pendingWrites, setPendingWrites] = useState(0);
  const [failedWrites, setFailedWrites] = useState(0);
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget<SettingsTarget>[] | null
  >(null);
  const writeInFlight = useRef(false);
  const queuedPatch = useRef<{ readonly key: string; readonly patch: ServerSettingsPatch } | null>(
    null,
  );

  const displayTargets = pendingWrites > 0 && pendingTargets !== null ? pendingTargets : targets;
  const reference = displayTargets[0] ?? null;
  const canWrite =
    targets.length > 0 &&
    targets.every((target) =>
      readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
    );
  const pending = pendingWrites > 0;
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
  const executeWrites = (
    writes: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly patch: ServerSettingsPatch;
    }>,
    after?: () => void,
  ) => {
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void saveSettingsWrites(targets, writes)
      .then((failure) => {
        if (failure === null) return;
        setFailedWrites((count) => count + 1);
        alert(failure.title, failure.message);
      })
      .finally(() => {
        writeInFlight.current = false;
        setPendingTargets(null);
        setPendingWrites((count) => count - 1);
        after?.();
      });
  };

  const write = (patch: ServerSettingsPatch): boolean => {
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      queuedPatch.current = {
        key: targetsKey,
        patch: queued?.key === targetsKey ? { ...queued.patch, ...patch } : patch,
      };
      return true;
    }
    const writes = allowedSettingChanges(targets, patch, {
      projectSelected,
      canWrite: (environmentId) => readEnvironmentScope(environmentId, AuthSettingsWriteScope),
    }).flatMap((change) => planServerSettingsWrites(change.targets, projectSelected, change.patch));
    if (writes.length === 0) return false;
    executeWrites(writes, () => {
      const queued = queuedPatch.current;
      queuedPatch.current = null;
      if (queued?.key === targetsKey) write({ ...patch, ...queued.patch });
    });
    return true;
  };

  const clearProjectOverrides = (keys = PAGE_PROJECT_KEYS[page]) => {
    if (writeInFlight.current || !canWrite) return;
    const writes = planMobileScopedSettingsClear(targets, keys);
    executeWrites(writes, () => {
      queuedPatch.current = null;
    });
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
      worktreesDirectory: uniformMobileSetting(displayTargets, "worktreesDirectory"),
      branchNamePrefix: uniformMobileSetting(displayTargets, "branchNamePrefix"),
      branchNameInstructions: uniformMobileSetting(displayTargets, "branchNameInstructions"),
    },
    write,
  });

  const navBar = (
    <SettingsFilterBar
      {...(texts.changed
        ? {
            confirm: {
              label: m(msg("Save")),
              busyLabel: pending ? m(msg("Saving…")) : undefined,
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

  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(displayTargets, key);
  const isMixed = (key: keyof ServerSettings) => scopedSettingsAreMixed(displayTargets, [key]);
  const managed = (...keys: ReadonlyArray<string>) => managedSettingReason(displayTargets, keys, m);
  const disabledFor = (key: keyof ServerSettings) =>
    !canWrite ||
    pending ||
    managed(key) !== undefined ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey));

  const managedOrganizations = [
    ...new Set(
      displayTargets.flatMap((target) => {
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
    targets.some((target) =>
      PAGE_PROJECT_KEYS[page].some((key) => target.sources[key] === "project"),
    );

  const autoSettleTargets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    projectMembers,
  );
  /** One setting with a few choices: its value, and a menu that explains each of them. */
  const choiceRow = <K extends keyof ServerSettings>(
    key: K,
    icon: string | undefined,
    label: string,
    options: ReadonlyArray<Choice<ServerSettings[K]>>,
    denial?: (value: ServerSettings[K]) => string | undefined,
  ) => {
    const selected = isMixed(key)
      ? undefined
      : options.find((option) => option.value === reference.settings[key]);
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
              const denied = denial?.(option.value);
              return {
                id: String(option.value),
                title: m(option.title),
                subtitle: denied ?? m(option.description),
                group: "",
                on: option === selected,
                disabled: denied !== undefined,
              };
            })}
            onSelect={(id) => {
              const option = offered.find((candidate) => String(candidate.value) === id);
              if (option) write({ [key]: option.value } as ServerSettingsPatch);
            }}
          />
        }
      />
    );
  };

  const settingsPage: SettingsPageWrites = {
    scope: targetsKey,
    targets,
    checkouts: projectMembers,
    projectSelected,
    canWrite: (environmentId) => readEnvironmentScope(environmentId, AuthSettingsWriteScope),
    saving: pending,
    failures: failedWrites,
    write,
  };
  const modelRow = (setting: ModelSettingKey, icon: string, label: string) => (
    <ModelSettingRow
      icon={icon}
      setting={setting}
      label={label}
      targets={displayTargets}
      disabled={disabledFor(setting)}
      onChange={write}
    />
  );
  const textRow = (setting: TextSettingKey, icon: string) => (
    <ValueRow
      icon={icon}
      label={m(TEXT_SETTINGS[setting].title)}
      value={textSettingValue(displayTargets, setting, m)}
      chevron="right"
      disabled={disabledFor(setting)}
      onPress={() => navigation.push("TextSetting", { setting })}
    />
  );

  const firstTarget = selectedTargets[0] ?? null;
  const readOnly = targets.find(
    ({ environment }) => !readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope),
  );

  return (
    <View layout={{ flex: 1 }}>
      {navBar}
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
              {!pending && hasProjectOverrides ? (
                <Button
                  label={m(msg("Use defaults"))}
                  tone="text"
                  disabled={!canWrite}
                  onPress={() => clearProjectOverrides()}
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
                managed(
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
                (mode) =>
                  displayTargets
                    .map(({ environment }) =>
                      managedRuntimeModeDenial(environment.serverConfig.managedPolicy, mode, m),
                    )
                    .find((denied) => denied !== undefined),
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
                  managed("responseStreamingMode"),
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
            {projectSelected || autoSettleTargets.length === 0 ? null : (
              <SettingsJumpTarget title={m(msg("Resume threads"))}>
                <SettingsJumpTarget title={m(msg("Snooze threads"))}>
                  <UsageLimitsSection page={settingsPage} targets={autoSettleTargets} />
                </SettingsJumpTarget>
              </SettingsJumpTarget>
            )}
            {autoSettleTargets.length === 0 ? null : (
              <SettingsJumpTarget title={m(msg("Merged threads"))}>
                <SettingsJumpTarget title={m(msg("Inactive threads"))}>
                  <SettingsJumpTarget title={m(msg("Keep threads with a PR"))}>
                    <AutoSettleSection page={settingsPage} targets={autoSettleTargets} />
                  </SettingsJumpTarget>
                </SettingsJumpTarget>
              </SettingsJumpTarget>
            )}
            <GroupedSection
              separated
              title={m(msg("Text generation"))}
              {...footerOf(managed("textGenerationModelSelection", "threadTitleInstructions"))}
            >
              {modelRow("textGenerationModelSelection", "brain", m(msg("Model")))}
              {textRow("threadTitleInstructions", "textformat")}
            </GroupedSection>
            {projectSelected ? null : (
              <GroupedSection
                title={m(msg("New projects"))}
                {...footerOf(managed("addProjectBaseDirectory"))}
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
                          disabled={
                            pending || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
                          }
                          onPress={() => executeWrites(revokeToolApprovalWrites([entry]))}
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
                  pending ||
                  !rememberedApprovals.every(({ environmentId }) =>
                    readEnvironmentScope(environmentId, AuthSettingsWriteScope),
                  )
                }
                onPress={() => executeWrites(revokeToolApprovalWrites(rememberedApprovals))}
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
                disabled={!canWrite || managed("sourceControlHosts") !== undefined}
              />
            ) : null}
            <SourceControlWritingSections
              targets={displayTargets}
              projectSelected={projectSelected}
              disabledFor={disabledFor}
              managed={managed}
              page={settingsPage}
            />
            <GroupedSection
              separated
              title={m(msg("Merging"))}
              footer={
                managed("pullRequestMergeMethod") ??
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
                      if (method !== undefined) write({ pullRequestMergeMethod: method });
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
                managed("worktreeSubmodules", ...(offersLocation ? ["worktreesDirectory"] : [])) ??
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
              managed={managed("branchNamingMode", "branchNamePrefix", "branchNameInstructions")}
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
            <WorktreeCleanupSection
              targets={displayTargets}
              projectSelected={projectSelected}
              disabled={!canWrite || pending}
              managed={managed}
              page={settingsPage}
              onInherit={() => clearProjectOverrides(["worktreeCleanup"])}
            />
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
                <BackgroundActivitySection
                  targets={displayTargets}
                  disabled={!canWrite || pending}
                  write={write}
                />
                <StorageCleanupSections
                  targets={displayTargets}
                  environments={selectedTargets}
                  pending={pending}
                  disabled={!canWrite || pending}
                  write={write}
                />
                <AgentFeedbackSection
                  targets={displayTargets}
                  disabled={!canWrite || pending}
                  write={write}
                />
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
  readonly page: SettingsPageWrites;
  /** The ones that settle threads on their own. */
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget<SettingsTarget>>;
}

function UsageLimitsSection({ page, targets }: AutoSettleProps) {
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
        targets={targets}
        setting="autoResumeLimitedThreads"
        icon="clock"
        title={m(msg("Resume threads"))}
        description={m(msg("When their limits reset"))}
      />
      <SettingSwitch
        page={page}
        targets={targets}
        setting="snoozeLimitedThreads"
        icon="alarm"
        title={m(msg("Snooze threads"))}
        description={m(msg("Until their limits reset"))}
      />
    </GroupedSection>
  );
}

function AutoSettleSection({ page, targets }: AutoSettleProps) {
  const m = useMessages();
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
        targets={targets}
        setting="sidebarAutoSettleOnMerge"
        icon="arrow.triangle.merge"
        title={m(msg("Merged threads"))}
        description={m(msg("When the pull request merges"))}
      />
      <SettingSwitch
        page={page}
        targets={targets}
        setting="sidebarAutoSettleAfterDays"
        icon="clock"
        title={m(msg("Inactive threads"))}
        description={m(msg("After days without activity"))}
        isOn={(settings) => settings.sidebarAutoSettleAfterDays !== null}
        patch={(on) => ({ sidebarAutoSettleAfterDays: on ? days : null })}
      />
      {onEverywhere ? <InactiveDaysRow page={page} targets={targets} /> : null}
      {offersKeepPullRequests ? (
        <SettingSwitch
          page={page}
          targets={targets}
          setting="sidebarAutoSettleKeepPullRequests"
          icon="arrow.triangle.pull"
          title={m(msg("Keep threads with a PR"))}
          description={m(msg("Until it merges or closes"))}
        />
      ) : null}
    </GroupedSection>
  );
}

function InactiveDaysRow({
  page,
  targets,
}: {
  readonly page: SettingsPageWrites;
  readonly targets: SettingsPageWrites["targets"];
}) {
  const m = useMessages();
  const theme = useTheme();
  const { days, inUse, disabled } = autoSettleDays(targets, page);
  const { picked, pick } = usePicked<number>(page, (value) =>
    inUse.every((count) => count === value),
  );
  const write = (value: number) => pick(value, { sidebarAutoSettleAfterDays: value });
  const locked = disabled || page.saving;
  const title = m(msg("Inactive days"));
  if (picked === null && inUse.length > 1) {
    const mixed = m(msg("Mixed"));
    return (
      <ValueRow
        indented
        label={title}
        value={mixed}
        chevron="down"
        disabled={locked}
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
      <AutoSettleDaysField value={picked ?? days} disabled={locked} onValueChange={write} />
    </View>
  );
}
