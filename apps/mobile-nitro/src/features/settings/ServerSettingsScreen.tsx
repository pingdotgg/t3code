import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
  supportsSharedSettingsSync,
} from "@t3tools/client-runtime/state/shared-settings";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import type { ModelSettingKey } from "@t3tools/client-runtime/settings-models";
import { settingSwitch } from "@t3tools/client-runtime/scoped-switch";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  TEXT_SETTINGS,
  type TextSettingKey,
  textSettingValue,
} from "@t3tools/client-runtime/settings-text";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type AgentFeedbackMode,
  type ProjectScopedServerSettingKey,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  codexMcpToolApprovalKey,
  BranchNamingMode,
  DEFAULT_SERVER_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
} from "@t3tools/contracts/settings";
import { msg, part, plural, type Msg } from "gt-i18n";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { ServerSettingsPage, SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, prompt } from "../../ui/uikit.ts";
import { BranchPickerScreen } from "../newChat/NewChatBranchScreen.tsx";
import {
  ChoiceMenuRow,
  ChoiceRow,
  Note,
  ScopedToggleRow,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  ToggleRow,
  ValueRow,
} from "./controls.tsx";
import {
  type SettingsTarget,
  SettingsFilterBar,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";
import { type KeepsSetting, ModelSettingRow } from "./ModelSettingRow.tsx";
import {
  clampAutoSettleDays,
  managedSettingReason,
  planAutoSettleSettingsSync,
  planMobileScopedSettingsClear,
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
  uniformMobileSetting,
} from "./scopedServerSettings.ts";
import { DatabaseStorageNotice } from "./DatabaseStorageNotice.tsx";
import { saveSettingsWrites } from "./settingsWrites.ts";
import { SourceControlSections } from "./SourceControlScreens.tsx";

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
  "source-control": ["defaultAutoPull", "removeAgentCreditsOnMerge"],
  worktrees: [
    "defaultWorktreeBaseBranch",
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

const BRANCH_NAMING_MODES: Readonly<
  Record<BranchNamingMode, { readonly title: string | Msg; readonly description: string | Msg }>
> = {
  static: {
    title: msg("Static prefix"),
    description: msg("Add your prefix to the generated branch name."),
  },
  semantic: {
    title: msg("Semantic prefix"),
    description: msg`Let the model choose ${{ examples: "feat/, fix/, refactor/" }}, or another prefix.`,
  },
  custom: {
    title: msg("Custom instructions"),
    description: msg("Generate the complete name with no added prefix or suffix."),
  },
};

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

type BooleanSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends boolean ? K : never;
}[keyof ServerSettings];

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

function BranchNamingSettings(props: {
  readonly mode: BranchNamingMode | null;
  readonly prefix: string | null;
  readonly instructions: string | null;
  readonly disabled: Readonly<Record<"mode" | "prefix" | "instructions", boolean>>;
  readonly footer?: string;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  type Field = "branchNamePrefix" | "branchNameInstructions";
  const drafts = useRef<Partial<Record<Field, { text: string; over: string | null }>>>({});
  const onChangeRef = useRef(props.onChange);
  const savedRef = useRef({ prefix: props.prefix, instructions: props.instructions });
  useEffect(() => {
    onChangeRef.current = props.onChange;
    savedRef.current = { prefix: props.prefix, instructions: props.instructions };
  });

  const [prefixDirty, setPrefixDirty] = useState(false);
  const [instructionsDirty, setInstructionsDirty] = useState(false);

  const edit = (field: Field, text: string) => {
    const saved =
      field === "branchNamePrefix" ? savedRef.current.prefix : savedRef.current.instructions;
    drafts.current[field] = { text, over: saved };
    const dirty = saved === null || text.trim() !== saved;
    if (field === "branchNamePrefix") setPrefixDirty(dirty);
    else setInstructionsDirty(dirty);
  };

  const take = (field: Field): ServerSettingsPatch => {
    const draft = drafts.current[field];
    delete drafts.current[field];
    if (field === "branchNamePrefix") setPrefixDirty(false);
    else setInstructionsDirty(false);
    const saved =
      field === "branchNamePrefix" ? savedRef.current.prefix : savedRef.current.instructions;
    if (draft === undefined || draft.over !== saved) return {};
    const value = draft.text.trim();
    return saved === null || value !== saved ? { [field]: value } : {};
  };

  const send = (patch: ServerSettingsPatch) => {
    if (Object.keys(patch).length > 0) onChangeRef.current(patch);
  };

  // Flush unsent text drafts when leaving the screen so Back never discards typed values.
  useEffect(
    () => () => {
      const patch = {
        ...(() => {
          const d = drafts.current.branchNamePrefix;
          delete drafts.current.branchNamePrefix;
          if (d === undefined || d.over !== savedRef.current.prefix) return {};
          const v = d.text.trim();
          return savedRef.current.prefix === null || v !== savedRef.current.prefix
            ? { branchNamePrefix: v }
            : {};
        })(),
        ...(() => {
          const d = drafts.current.branchNameInstructions;
          delete drafts.current.branchNameInstructions;
          if (d === undefined || d.over !== savedRef.current.instructions) return {};
          const v = d.text.trim();
          return savedRef.current.instructions === null || v !== savedRef.current.instructions
            ? { branchNameInstructions: v }
            : {};
        })(),
      };
      if (Object.keys(patch).length > 0) onChangeRef.current(patch);
    },
    [],
  );

  return (
    <GroupedSection {...(props.footer === undefined ? {} : { footer: props.footer })}>
      <ChoiceMenuRow
        label={m(msg("Worktree branch naming"))}
        options={BranchNamingMode.literals.map((mode) => ({
          id: mode,
          ...BRANCH_NAMING_MODES[mode],
        }))}
        selected={props.mode}
        unselected={m(msg("Mixed"))}
        disabled={props.disabled.mode}
        onSelect={(branchNamingMode) => props.onChange({ branchNamingMode })}
      />
      {props.mode === "static" ? (
        <View
          key={`prefix:${props.prefix ?? "mixed"}`}
          layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}
        >
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {m(
              msg`Use ${{ short: "t3" }} or ${{ slash: "t3/" }} for ${{ example: "t3/add-search" }}. Leave empty for no prefix.`,
            )}
          </Text>
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
            style={{ background: theme.inputBackground, cornerRadius: 12 }}
          >
            <TextInput
              defaultValue={props.prefix ?? ""}
              placeholder={props.prefix === null ? m(msg("Mixed")) : m(msg("No prefix"))}
              onTextChanged={(change) => edit("branchNamePrefix", change.text)}
              onBeforeTextChange={(e) => (props.disabled.prefix ? e.text : e.proposedText)}
              layout={{ minHeight: 36 }}
            />
          </View>
          {prefixDirty ? (
            <View layout={{ alignItems: "flex-end" }}>
              <Button
                label={m(msg("Save prefix"))}
                tone="secondary"
                disabled={props.disabled.prefix}
                onPress={() => send(take("branchNamePrefix"))}
              />
            </View>
          ) : null}
        </View>
      ) : null}
      {props.mode === "custom" ? (
        <View
          key={`instructions:${props.instructions ?? "mixed"}`}
          layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}
        >
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {m(msg("Append instructions to the naming prompt."))}
          </Text>
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8 }}
            style={{ background: theme.inputBackground, cornerRadius: 12 }}
          >
            <TextInput
              defaultValue={props.instructions ?? ""}
              placeholder={
                props.instructions === null
                  ? m(msg("Mixed. Enter instructions for all selected targets."))
                  : m(
                      msg`Use ${{ prefix: "julius/" }} followed by the issue ID and a short description.`,
                    )
              }
              multiline
              onTextChanged={(change) => edit("branchNameInstructions", change.text)}
              onBeforeTextChange={(e) => (props.disabled.instructions ? e.text : e.proposedText)}
              layout={{ minHeight: 92 }}
            />
          </View>
          {instructionsDirty ? (
            <View layout={{ alignItems: "flex-end" }}>
              <Button
                label={m(msg("Save instructions"))}
                tone="secondary"
                disabled={props.disabled.instructions}
                onPress={() => send(take("branchNameInstructions"))}
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </GroupedSection>
  );
}

export function ServerSettingsScreen() {
  const { page } = useRoute().params as SettingsRoutes["ServerSettings"];
  return <ServerSettingsDetail page={page} />;
}

export function WorktreeBranchScreen() {
  return <ServerSettingsDetail page="worktrees" pickBranch />;
}

function ServerSettingsDetail({
  page,
  pickBranch,
}: {
  readonly page: ServerSettingsPage;
  readonly pickBranch?: boolean;
}) {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const theme = useTheme();
  const m = useMessages();
  const {
    selectedTargets,
    scopeConfigPending,
    projectGroups,
    selectedProjectKey,
    selectableProjectGroups,
    selectProject,
  } = useSettingsScopeFilter();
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
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget<SettingsTarget>[] | null
  >(null);
  const writeInFlight = useRef(false);
  const queuedPatch = useRef<{
    readonly key: string;
    readonly patch: ServerSettingsPatch;
    readonly keeps?: KeepsSetting | undefined;
  } | null>(null);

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
        if (failure !== null) alert(failure.title, failure.message);
        else if (pickBranch && navigation.isFocused()) navigation.goBack();
      })
      .finally(() => {
        writeInFlight.current = false;
        setPendingTargets(null);
        setPendingWrites((count) => count - 1);
        after?.();
      });
  };

  /** Saves to every target but the ones `keeps` picks out. */
  const write = (patch: ServerSettingsPatch, keeps?: KeepsSetting) => {
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      queuedPatch.current = {
        key: targetsKey,
        patch: queued?.key === targetsKey ? { ...queued.patch, ...patch } : patch,
        keeps,
      };
      return;
    }
    if (
      targets.length === 0 ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    ) {
      return;
    }
    const writes = planServerSettingsWrites(
      keeps === undefined ? targets : targets.filter((target) => !keeps(target)),
      projectSelected,
      patch,
    );
    executeWrites(writes, () => {
      const queued = queuedPatch.current;
      queuedPatch.current = null;
      if (queued?.key === targetsKey) write({ ...patch, ...queued.patch }, queued.keeps);
    });
  };

  const clearProjectOverrides = () => {
    if (writeInFlight.current || !canWrite) return;
    const writes = planMobileScopedSettingsClear(targets, PAGE_PROJECT_KEYS[page]);
    executeWrites(writes, () => {
      queuedPatch.current = null;
    });
  };

  const navBar = <SettingsFilterBar title={m(SERVER_SETTINGS_TITLES[page])} />;

  if (pickBranch && !projectSelected) {
    return (
      <View layout={{ flex: 1 }}>
        <NavigationBar itemStyle="standard" title={{ text: m(msg("Choose project")) }} />
        <SettingsPage lazy>
          {selectableProjectGroups.length === 0 ? (
            <Note>{m(msg("Select a project with a checkout on a connected environment."))}</Note>
          ) : (
            <GroupedSection>
              {selectableProjectGroups.map((candidate) => (
                <GroupedRow
                  key={candidate.key}
                  icon="folder"
                  title={candidate.label}
                  chevron
                  onPress={() => selectProject(candidate.key)}
                />
              ))}
            </GroupedSection>
          )}
        </SettingsPage>
      </View>
    );
  }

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
  const isMixed = (key: keyof ServerSettings) =>
    displayTargets.some((entry) => entry.settings[key] !== reference.settings[key]);
  const managed = (...keys: ReadonlyArray<keyof ServerSettings>) =>
    managedSettingReason(displayTargets, keys, m);
  const disabledFor = (key: keyof ServerSettings) =>
    !canWrite ||
    pending ||
    managed(key) !== undefined ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey));

  if (pickBranch && selectedProject) {
    const project =
      projectMembers?.find(
        (candidate) =>
          candidate.environmentId === reference.environment.environmentId &&
          candidate.id === reference.projectId,
      ) ?? null;
    const disabled = disabledFor("defaultWorktreeBaseBranch");
    const choose = (branch: string | null) => {
      if (!disabled) write({ defaultWorktreeBaseBranch: branch });
    };
    return (
      <BranchPickerScreen
        key={targetsKey}
        title={selectedProject.label}
        project={project}
        selected={uniform("defaultWorktreeBaseBranch")}
        disabled={disabled}
        onSelect={(branch) => choose(branch.name)}
      >
        <View key="automatic" layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
          <GroupedSection>
            <ChoiceRow
              title={m(msg("Automatic"))}
              description={
                managed("defaultWorktreeBaseBranch") ??
                m(
                  msg(
                    "Use the repository’s default branch, or the current branch if no default is available.",
                  ),
                )
              }
              selected={
                !isMixed("defaultWorktreeBaseBranch") &&
                reference.settings.defaultWorktreeBaseBranch === null
              }
              disabled={disabled}
              onPress={() => choose(null)}
            />
          </GroupedSection>
        </View>
      </BranchPickerScreen>
    );
  }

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

  const hasProjectOverrides =
    projectSelected &&
    targets.some((target) =>
      PAGE_PROJECT_KEYS[page].some((key) => target.sources[key] === "project"),
    );

  const autoSettleTargets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    projectMembers,
  );
  const autoSettleRef = autoSettleTargets[0] ?? null;
  const autoSettleSync =
    autoSettleRef === null
      ? null
      : planAutoSettleSettingsSync(
          {
            environmentId: autoSettleRef.environment.environmentId,
            projectId: autoSettleRef.projectId,
            settings: autoSettleRef.settings,
          },
          autoSettleTargets.map((target) => ({
            environmentId: target.environment.environmentId,
            projectId: target.projectId,
            label: target.environment.label,
            settings: target.settings,
          })),
        );

  /** One setting with a few choices: its value, and a menu that explains each of them. */
  const choiceRow = <K extends keyof ServerSettings>(
    key: K,
    icon: string | undefined,
    label: string,
    options: ReadonlyArray<Choice<ServerSettings[K]>>,
    denial?: (value: ServerSettings[K]) => string | undefined,
  ) => {
    const offered = options.filter((option) => option.value !== null || !projectSelected);
    return (
      <ChoiceMenuRow
        {...(icon === undefined ? {} : { icon })}
        label={label}
        options={offered.map((option) => ({
          ...option,
          id: String(option.value),
          denied: denial?.(option.value),
        }))}
        selected={isMixed(key) ? null : String(reference.settings[key])}
        unselected={m(msg({ context: "values differ across targets" })`Mixed`)}
        disabled={disabledFor(key)}
        onSelect={(id) => {
          const option = offered.find(({ value }) => String(value) === id);
          if (option) write({ [key]: option.value } as ServerSettingsPatch);
        }}
      />
    );
  };

  const toggle = (key: BooleanSettingKey, title: string, description: string) => {
    const lockedReason = managed(key);
    const envOnlyNote =
      projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey)
        ? m(msg("Environment-wide setting. Select All projects to change it."))
        : description;
    return (
      <ToggleRow
        title={title}
        description={lockedReason ?? envOnlyNote}
        value={uniform(key)}
        disabled={disabledFor(key)}
        onChange={(value) => write({ [key]: value } as ServerSettingsPatch)}
      />
    );
  };

  const switchRow = (
    key: BooleanSettingKey,
    icon: string,
    title: string,
    description: string,
    rowTargets: ReadonlyArray<ScopedMobileSettingsTarget> = displayTargets,
  ) => (
    <ScopedToggleRow
      icon={icon}
      title={title}
      description={description}
      state={{
        ...settingSwitch(rowTargets, (settings) => settings[key], managed(key), m),
        disabled: disabledFor(key),
      }}
      saving={false}
      onChange={(value) => write({ [key]: value } as ServerSettingsPatch)}
    />
  );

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
  const inactiveDays = autoSettleTargets.flatMap(
    ({ settings }) => settings.sidebarAutoSettleAfterDays ?? [],
  );
  /** The first count in use, so turning it on for the rest keeps what is already set. */
  const afterDays = inactiveDays[0] ?? AUTO_SETTLE_DEFAULT_DAYS;
  const settlesInactive = inactiveDays.length === autoSettleTargets.length;
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    inactiveDays.length > 0 &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.threadAutoSettlementScope === true,
    );

  return (
    <View layout={{ flex: 1 }}>
      {navBar}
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
            {!projectSelected && autoSettleRef !== null ? (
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
                  autoSettleTargets,
                )}
                {switchRow(
                  "snoozeLimitedThreads",
                  "alarm",
                  m(msg("Snooze threads")),
                  m(msg("Until their limits reset")),
                  autoSettleTargets,
                )}
              </GroupedSection>
            ) : null}
            {autoSettleRef !== null ? (
              <GroupedSection separated title={m(msg("Auto-settle"))}>
                {switchRow(
                  "sidebarAutoSettleOnMerge",
                  "arrow.triangle.merge",
                  m(msg("Merged threads")),
                  m(msg("When the pull request merges")),
                  autoSettleTargets,
                )}
                <ScopedToggleRow
                  icon="clock"
                  title={m(msg("Inactive threads"))}
                  description={m(msg("After days without activity"))}
                  state={{
                    ...settingSwitch(
                      autoSettleTargets,
                      (settings) => settings.sidebarAutoSettleAfterDays !== null,
                      managed("sidebarAutoSettleAfterDays"),
                      m,
                    ),
                    disabled: disabledFor("sidebarAutoSettleAfterDays"),
                  }}
                  saving={false}
                  onChange={(on) => write({ sidebarAutoSettleAfterDays: on ? afterDays : null })}
                />
                {settlesInactive ? (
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
                    <Text
                      fontSize={17}
                      color={theme.foreground}
                      numberOfLines={1}
                      layout={{ flex: 1 }}
                    >
                      {m(msg("Inactive days"))}
                    </Text>
                    <AutoSettleDaysField
                      value={afterDays}
                      disabled={disabledFor("sidebarAutoSettleAfterDays")}
                      onValueChange={(value) => write({ sidebarAutoSettleAfterDays: value })}
                    />
                  </View>
                ) : null}
                {offersKeepPullRequests
                  ? switchRow(
                      "sidebarAutoSettleKeepPullRequests",
                      "arrow.triangle.pull",
                      m(msg("Keep threads with a PR")),
                      m(msg("Until it merges or closes")),
                      autoSettleTargets,
                    )
                  : null}
              </GroupedSection>
            ) : null}
            {!pending && autoSettleSync !== null && autoSettleSync.mismatches.length > 0 ? (
              <GroupedSection title={m(msg("Across environments"))}>
                <View layout={{ gap: 10, padding: 18 }}>
                  <Text fontSize={16} color={theme.foreground}>
                    {m(msg("Auto-settle defaults differ"))}
                  </Text>
                  <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                    {autoSettleSync.mismatches.map((mismatch) => mismatch.label).join(", ")}
                  </Text>
                  <Button
                    label={m(msg("Apply auto-settle defaults"))}
                    tone="secondary"
                    disabled={
                      disabledFor("sidebarAutoSettleOnMerge") ||
                      disabledFor("sidebarAutoSettleAfterDays")
                    }
                    onPress={() => write(autoSettleSync.patch)}
                  />
                </View>
              </GroupedSection>
            ) : null}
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
            {!projectSelected && firstTarget !== null ? (
              <SourceControlSections target={firstTarget} canWrite={canWrite} />
            ) : null}
            <GroupedSection title={m(msg("Pull requests"))}>
              {toggle(
                "removeAgentCreditsOnMerge",
                m(msg("Remove agent credits when merging")),
                m(
                  msg(
                    "Remove recognized agent credits from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.",
                  ),
                ),
              )}
            </GroupedSection>
            <GroupedSection title={m(msg("Default branch"))}>
              {toggle(
                "defaultAutoPull",
                m(msg("Automatically pull")),
                m(msg("Keep the default branch current when there are no local changes.")),
              )}
            </GroupedSection>
            <GroupedSection title={m(msg("Clones"))}>
              {toggle(
                "ghqCloneLayout",
                m(msg("Clone into host folders")),
                m(
                  msg`Clones go to ${{ path: "github.com/owner/repo" }} under the Add project folder, like ${{ tool: "ghq" }}.`,
                ),
              )}
            </GroupedSection>
          </>
        ) : null}

        {page === "worktrees" ? (
          <>
            <GroupedSection title={m(msg("New worktrees"))}>
              <GroupedRow
                title={m(msg("Default base branch"))}
                subtitle={
                  !projectSelected
                    ? m(msg("Choose a project to set its starting branch for new worktrees."))
                    : (managed("defaultWorktreeBaseBranch") ??
                      (isMixed("defaultWorktreeBaseBranch")
                        ? m(msg("Mixed"))
                        : (reference.settings.defaultWorktreeBaseBranch ?? m(msg("Automatic")))))
                }
                disabled={projectSelected && disabledFor("defaultWorktreeBaseBranch")}
                chevron
                onPress={() => navigation.push("WorktreeBranch")}
              />
              {toggle(
                "newWorktreesStartFromOrigin",
                m(msg("Start from remote")),
                m(
                  msg(
                    "Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.",
                  ),
                ),
              )}
            </GroupedSection>
            <GroupedSection {...footerOf(managed("worktreeSubmodules"))}>
              {choiceRow("worktreeSubmodules", undefined, m(msg("Submodules")), SUBMODULE_CHOICES)}
            </GroupedSection>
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
              {...footerOf(
                managed("branchNamingMode", "branchNamePrefix", "branchNameInstructions"),
              )}
              onChange={write}
            />
          </>
        ) : null}

        {page === "maintenance" ? (
          <MaintenanceSections
            projectSelected={projectSelected}
            toggle={toggle}
            onOpenEnvironment={(environmentId) => navigation.push("Environment", { environmentId })}
            targets={selectedTargets}
          />
        ) : null}
      </SettingsPage>
    </View>
  );
}

const footerOf = (footer: string | undefined) => (footer === undefined ? {} : { footer });

function MaintenanceSections(props: {
  readonly projectSelected: boolean;
  readonly targets: ReadonlyArray<SettingsTarget>;
  readonly toggle: (
    key:
      | "enableProviderUpdateChecks"
      | "continueThreadsAfterServerUpdate"
      | "keepAwakeWhileAgentsWork",
    title: string,
    description: string,
  ) => ReactNode;
  readonly onOpenEnvironment: (environmentId: SettingsTarget["environmentId"]) => void;
}) {
  const m = useMessages();
  const symbolOf = useEnvironmentSymbol();
  const feedback = props.projectSelected
    ? []
    : props.targets.filter(
        (entry) => entry.serverConfig.environment.capabilities.agentFeedback === true,
      );
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {props.projectSelected ? null : (
        <DatabaseStorageNotice
          targets={props.targets.filter(
            (target) => target.serverConfig.environment.capabilities.databaseStorage === true,
          )}
        />
      )}
      {props.projectSelected ? null : (
        <GroupedSection title={m(msg("Manage environments"))}>
          {props.targets.map((target) => (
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
      <GroupedSection title={m(msg("Updates"))}>
        {props.toggle(
          "enableProviderUpdateChecks",
          m(msg("Check provider updates")),
          m(
            msg(
              "Check installed provider CLIs for newer versions and fetch model catalog updates. When off, new models may not appear.",
            ),
          ),
        )}
        {props.toggle(
          "continueThreadsAfterServerUpdate",
          m(msg("Continue after restart")),
          m(msg("Resume interrupted threads after an update or restart.")),
        )}
        {props.toggle(
          "keepAwakeWhileAgentsWork",
          m(msg("Keep awake while agents work")),
          m(
            msg(
              "Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.",
            ),
          ),
        )}
      </GroupedSection>
      {feedback.map((entry) => (
        <AgentFeedbackSection
          key={`feedback:${entry.environmentId}`}
          environment={entry}
          single={props.targets.length === 1}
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
          void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
            environmentId: environment.environmentId,
            input: { patch: { agentFeedback: { mode: chosen } } },
          })
        }
      />
    </GroupedSection>
  );
}
