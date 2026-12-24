import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
  supportsSharedSettingsSync,
} from "@t3tools/client-runtime/state/shared-settings";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { SECRET_REQUEST_PERSISTENCE_CHOICES } from "@t3tools/client-runtime/secret-request";
import {
  runAtomCommand,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { SavedSecretRequestSummary } from "@t3tools/contracts/secretRequest";
import {
  type AgentFeedbackMode,
  type ProjectScopedServerSettingKey,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  codexMcpToolApprovalKey,
  BranchNamingMode,
  DEFAULT_SERVER_SETTINGS,
  effectiveSecretRequestPersistence,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
} from "@t3tools/contracts/settings";
import { msg, part, plural, type Msg } from "gt-i18n";
import * as Equal from "effect/Equal";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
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
import { prompt } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import {
  ActionRow,
  ChoiceRow,
  Note,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  ToggleRow,
} from "./controls.tsx";
import {
  type SettingsTarget,
  useSettingsEnvironmentMenu,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";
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
import { SourceControlSections } from "./SourceControlScreens.tsx";

export const SERVER_SETTINGS_TITLES: Record<ServerSettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Threads`,
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

const PAGE_PROJECT_KEYS: Record<ServerSettingsPage, readonly ProjectScopedServerSettingKey[]> = {
  threads: [
    "sideChatModelSelection",
    "defaultThreadEnvMode",
    "defaultRuntimeMode",
    "responseStreamingMode",
    "enableAgentBrowserAccess",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
  ],
  "source-control": ["defaultAutoPull", "removeAgentCreditsOnMerge"],
  worktrees: [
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
    <GroupedSection
      title={
        props.mode === null
          ? `${m(msg("Worktree branch naming"))} · ${m(msg("Mixed"))}`
          : m(msg("Worktree branch naming"))
      }
      {...(props.footer === undefined ? {} : { footer: props.footer })}
    >
      {BranchNamingMode.literals.map((mode) => (
        <ChoiceRow
          key={mode}
          title={m(BRANCH_NAMING_MODES[mode].title)}
          description={m(BRANCH_NAMING_MODES[mode].description)}
          selected={props.mode === mode}
          disabled={props.disabled.mode}
          onPress={() => props.onChange({ branchNamingMode: mode })}
        />
      ))}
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

function NewProjectsDirectorySettings(props: {
  readonly value: string | null;
  readonly disabled: boolean;
  readonly footer?: string;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const draftRef = useRef<{ text: string; over: string | null } | undefined>(undefined);
  const onChangeRef = useRef(props.onChange);
  const savedRef = useRef(props.value);
  useEffect(() => {
    onChangeRef.current = props.onChange;
    savedRef.current = props.value;
  });

  const [dirty, setDirty] = useState(false);

  const edit = (text: string) => {
    const saved = savedRef.current;
    draftRef.current = { text, over: saved };
    setDirty(saved === null || text.trim() !== saved);
  };

  const take = (): ServerSettingsPatch => {
    const draft = draftRef.current;
    draftRef.current = undefined;
    setDirty(false);
    const saved = savedRef.current;
    if (draft === undefined || draft.over !== saved) return {};
    const value = draft.text.trim();
    return saved === null || value !== saved ? { newProjectsDirectory: value } : {};
  };

  const send = (patch: ServerSettingsPatch) => {
    if (Object.keys(patch).length > 0) onChangeRef.current(patch);
  };

  useEffect(
    () => () => {
      const draft = draftRef.current;
      draftRef.current = undefined;
      if (draft === undefined || draft.over !== savedRef.current) return;
      const value = draft.text.trim();
      if (savedRef.current === null || value !== savedRef.current) {
        onChangeRef.current({ newProjectsDirectory: value });
      }
    },
    [],
  );

  return (
    <GroupedSection
      title={
        props.value === null
          ? `${m(msg("New project folder"))} · ${m(msg("Mixed"))}`
          : m(msg("New project folder"))
      }
      {...(props.footer === undefined ? {} : { footer: props.footer })}
    >
      <View
        key={props.value === null ? "mixed" : `v:${props.value}`}
        layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}
      >
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(
            msg(
              "Folder where new repositories created by name are stored, such as ~/code or D:\\repos. Existing projects stay where they are. Leave empty to use the S3 home folder.",
            ),
          )}
        </Text>
        <View
          layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
          style={{ background: theme.inputBackground, cornerRadius: 12 }}
        >
          <TextInput
            defaultValue={props.value ?? ""}
            placeholder={props.value === null ? m(msg("Mixed")) : m(msg("Default"))}
            onTextChanged={(change) => edit(change.text)}
            onBeforeTextChange={(e) => (props.disabled ? e.text : e.proposedText)}
            layout={{ minHeight: 36 }}
          />
        </View>
        {dirty ? (
          <View layout={{ alignItems: "flex-end" }}>
            <Button
              label={m(msg("Save folder"))}
              tone="secondary"
              disabled={props.disabled}
              onPress={() => send(take())}
            />
          </View>
        ) : null}
      </View>
    </GroupedSection>
  );
}

export function ServerSettingsScreen() {
  const { page } = useRoute().params as SettingsRoutes["ServerSettings"];
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const theme = useTheme();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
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
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget<SettingsTarget>[] | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const writeInFlight = useRef(false);
  const queuedPatch = useRef<{ readonly key: string; readonly patch: ServerSettingsPatch } | null>(
    null,
  );

  const displayTargets = pendingWrites > 0 && pendingTargets !== null ? pendingTargets : targets;
  const reference = displayTargets[0] ?? null;
  const sideChatConfig = useAtomValue(
    serverEnvironment.configValueAtom(reference?.environment.environmentId ?? null),
  );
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
    setError(null);
    void Promise.all(
      writes.map((entry) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId: entry.environmentId, input: { patch: entry.patch } },
          { reportFailure: false },
        ),
      ),
    )
      .then((results) => {
        const failed = results.find((result) => result._tag === "Failure");
        if (failed?._tag === "Failure") {
          const cause = squashAtomCommandFailure(failed);
          setError(cause instanceof Error ? cause.message : mNow(msg("Could not save settings")));
        }
      })
      .finally(() => {
        writeInFlight.current = false;
        setPendingTargets(null);
        setPendingWrites((count) => count - 1);
        after?.();
      });
  };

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
      targets.length === 0 ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    ) {
      return;
    }
    const writes = planServerSettingsWrites(targets, projectSelected, patch);
    executeWrites(writes, () => {
      const queued = queuedPatch.current;
      queuedPatch.current = null;
      if (queued?.key === targetsKey) write({ ...patch, ...queued.patch });
    });
  };

  const clearProjectOverrides = () => {
    if (writeInFlight.current || !canWrite) return;
    const writes = planMobileScopedSettingsClear(targets, PAGE_PROJECT_KEYS[page]);
    executeWrites(writes, () => {
      queuedPatch.current = null;
    });
  };

  const navBar = (
    <NavigationBar
      itemStyle="standard"
      title={{ text: m(SERVER_SETTINGS_TITLES[page]) }}
      {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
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
  const isMixed = (key: keyof ServerSettings) =>
    displayTargets.some((entry) => !Equal.equals(entry.settings[key], reference.settings[key]));
  const managed = (...keys: ReadonlyArray<keyof ServerSettings>) =>
    managedSettingReason(displayTargets, keys, m);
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

  const choices = <K extends keyof ServerSettings>(
    key: K,
    title: string,
    options: ReadonlyArray<Choice<ServerSettings[K]>>,
    nullable = false,
  ) => {
    const mixed = !pending && (nullable ? isMixed(key) : uniform(key) === null);
    const filtered =
      nullable && projectSelected ? options.filter((o) => o.value !== null) : options;
    return (
      <GroupedSection
        title={mixed ? `${title} · ${m(msg("Mixed"))}` : title}
        {...footerOf(managed(key))}
      >
        {filtered.map((option) => (
          <ChoiceRow
            key={String(option.value)}
            title={m(option.title)}
            description={m(option.description)}
            selected={!(nullable && isMixed(key)) && uniform(key) === option.value}
            disabled={disabledFor(key)}
            onPress={() => write({ [key]: option.value } as ServerSettingsPatch)}
          />
        ))}
      </GroupedSection>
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

  const firstTarget = selectedTargets[0] ?? null;
  const afterDays = autoSettleRef?.settings.sidebarAutoSettleAfterDays ?? null;
  const sideChatMixed = isMixed("sideChatModelSelection");
  const sideChatSelection = reference.settings.sideChatModelSelection;
  const sideChatProvider = sideChatSelection
    ? (sideChatConfig?.providers ?? []).find(
        (candidate) => candidate.instanceId === sideChatSelection.instanceId,
      )
    : undefined;
  const sideChatModelLabel = sideChatMixed
    ? m(msg({ context: "values differ across targets" })`Mixed`)
    : sideChatSelection === null
      ? m(msg({ context: "side chat inherits parent thread model" })`Parent thread`)
      : (sideChatProvider?.models.find(
          (candidate) =>
            candidate.slug === sideChatSelection.model ||
            candidate.aliases?.includes(sideChatSelection.model),
        )?.name ?? sideChatSelection.model);
  const sideChatSectionTitle =
    !pending && sideChatMixed
      ? `${m(msg("Side chat model"))} · ${m(msg("Mixed"))}`
      : m(msg("Side chat model"));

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
              title={sideChatSectionTitle}
              footer={
                managed("sideChatModelSelection") ??
                m(msg`Default model for ${{ command: "/side" }}.`)
              }
            >
              <GroupedRow
                title={m(msg("Model"))}
                detail={sideChatModelLabel}
                chevron
                disabled={disabledFor("sideChatModelSelection")}
                onPress={() =>
                  openModelPickerForDraft({
                    environmentId: reference.environment.environmentId,
                    projectId: reference.projectId,
                    selection: sideChatMixed ? null : reference.settings.sideChatModelSelection,
                    onSelectModel: (next) => write({ sideChatModelSelection: next }),
                  })
                }
              />
              {sideChatMixed || sideChatSelection !== null ? (
                <ActionRow
                  icon="arrow.uturn.backward"
                  title={m(msg("Use parent thread's model"))}
                  disabled={disabledFor("sideChatModelSelection")}
                  onPress={() => write({ sideChatModelSelection: null })}
                />
              ) : null}
            </GroupedSection>
            {choices("defaultThreadEnvMode", m(msg("Default workspace")), WORKSPACE_CHOICES, true)}
            {choices("defaultRuntimeMode", m(msg("Default permissions")), RUNTIME_MODE_CHOICES)}
            {choices("responseStreamingMode", m(msg("Response streaming")), STREAMING_CHOICES)}
            {projectSelected ? null : (
              <GroupedSection>
                {toggle(
                  "promptSuggestionsEnabled",
                  m(msg("Suggest next prompt")),
                  m(
                    msg(
                      "Show a predicted next message in the empty composer after a turn, for providers that support it. Tab uses it on web and desktop, Space on mobile. Each is an extra cached request on your plan. Open threads may need a restart to pick up a change.",
                    ),
                  ),
                )}
              </GroupedSection>
            )}
            <GroupedSection title={m(msg("Preview browser"))}>
              {toggle(
                "enableAgentBrowserAccess",
                m(msg("Agent browser access")),
                m(msg("Allow agents to use the in-app preview browser.")),
              )}
            </GroupedSection>
            {!projectSelected ? (
              <GroupedSection title={m(msg("Linked environments"))}>
                {toggle(
                  "enableAgentLinkedEnvironments",
                  m(msg("Agent linked environments")),
                  m(
                    msg(
                      "Allow agents to list, link, and work across linked environments. Turn off if you use other tools (such as a board) for agent communication.",
                    ),
                  ),
                )}
              </GroupedSection>
            ) : null}
            {!projectSelected ? (
              <SecretRequestPersistenceNitroSection
                targets={displayTargets}
                selectedValue={uniform("secretRequestPersistence")}
                disabled={disabledFor("secretRequestPersistence")}
                canWrite={canWrite}
                onSelect={(value) => write({ secretRequestPersistence: value })}
              />
            ) : null}
            {!projectSelected && autoSettleRef !== null ? (
              <GroupedSection title={m(msg("Usage limits"))}>
                {toggle(
                  "autoResumeLimitedThreads",
                  m(msg("Resume after usage limits")),
                  m(
                    msg(
                      "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
                    ),
                  ),
                )}
                {toggle(
                  "snoozeLimitedThreads",
                  m(msg("Snooze until limits reset")),
                  m(
                    msg(
                      "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.",
                    ),
                  ),
                )}
              </GroupedSection>
            ) : null}
            {autoSettleRef !== null ? (
              <GroupedSection title={m(msg("Auto-settle"))}>
                <ToggleRow
                  title={m(msg("Auto-settle merged threads"))}
                  value={autoSettleRef.settings.sidebarAutoSettleOnMerge}
                  disabled={disabledFor("sidebarAutoSettleOnMerge")}
                  onChange={(value) => write({ sidebarAutoSettleOnMerge: value })}
                />
                <ToggleRow
                  title={m(msg("Auto-settle inactive threads"))}
                  value={afterDays !== null}
                  disabled={disabledFor("sidebarAutoSettleAfterDays")}
                  onChange={(value) =>
                    write({ sidebarAutoSettleAfterDays: value ? AUTO_SETTLE_DEFAULT_DAYS : null })
                  }
                />
                {afterDays !== null ? (
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 12,
                      minHeight: 52,
                      paddingLeft: 18,
                      paddingRight: 18,
                      paddingTop: 8,
                      paddingBottom: 8,
                    }}
                  >
                    <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
                      {m(msg("Inactive days"))}
                    </Text>
                    <AutoSettleDaysField
                      value={afterDays}
                      disabled={disabledFor("sidebarAutoSettleAfterDays")}
                      onValueChange={(value) => write({ sidebarAutoSettleAfterDays: value })}
                    />
                  </View>
                ) : null}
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
            {!projectSelected &&
            selectedTargets.every(
              (target) =>
                target.serverConfig.environment.capabilities.newProjectsDirectory === true,
            ) ? (
              <NewProjectsDirectorySettings
                key={targetsKey}
                value={uniform("newProjectsDirectory")}
                disabled={disabledFor("newProjectsDirectory")}
                {...(managed("newProjectsDirectory") === undefined
                  ? {}
                  : { footer: managed("newProjectsDirectory") })}
                onChange={write}
              />
            ) : null}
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
            {choices("worktreeSubmodules", m(msg("Worktree submodules")), SUBMODULE_CHOICES, true)}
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

        {error === null ? null : <Note tone="danger">{error}</Note>}
      </SettingsPage>
    </View>
  );
}

const footerOf = (footer: string | undefined) => (footer === undefined ? {} : { footer });

const NO_SAVED_NITRO_SECRETS: ReadonlyArray<SavedSecretRequestSummary> = [];

function SecretRequestPersistenceNitroSection(props: {
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly selectedValue: ServerSettings["secretRequestPersistence"] | null;
  readonly disabled: boolean;
  readonly canWrite: boolean;
  readonly onSelect: (value: ServerSettings["secretRequestPersistence"]) => void;
}) {
  const m = useMessages();
  const overridden = props.targets.some(
    (target) => target.environment.serverConfig.secretRequestPersistenceOverride !== undefined,
  );
  const singleTarget = props.targets.length === 1 ? (props.targets[0] ?? null) : null;
  const effectiveValue =
    singleTarget !== null
      ? effectiveSecretRequestPersistence({
          settings: singleTarget.settings,
          override: singleTarget.environment.serverConfig.secretRequestPersistenceOverride,
        })
      : props.selectedValue;
  const canListSaved =
    singleTarget !== null &&
    singleTarget.environment.serverConfig.secretRequestCachedReuse === true;

  return (
    <>
      <GroupedSection
        title={
          !overridden && props.selectedValue === null
            ? `${m(msg("Secure entry"))} · ${m(msg("Mixed"))}`
            : m(msg("Secure entry"))
        }
        {...footerOf(
          overridden
            ? m(msg("Set by T3CODE_SECRET_REQUEST_PERSISTENCE on this server."))
            : undefined,
        )}
      >
        {SECRET_REQUEST_PERSISTENCE_CHOICES.map((choice) => (
          <ChoiceRow
            key={choice.value}
            title={m(choice.title)}
            description={m(choice.description)}
            selected={effectiveValue === choice.value}
            disabled={props.disabled || overridden}
            onPress={() => props.onSelect(choice.value)}
          />
        ))}
      </GroupedSection>
      {canListSaved && singleTarget !== null ? (
        <SavedSecretRequestsNitroSection
          environmentId={singleTarget.environment.environmentId}
          reuseEnabled={effectiveValue === "reuse"}
          canWrite={props.canWrite}
        />
      ) : null}
    </>
  );
}

function SavedSecretRequestsNitroSection(props: {
  readonly environmentId: EnvironmentId;
  readonly reuseEnabled: boolean;
  readonly canWrite: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const queryAtom = serverEnvironment.savedSecretRequests({
    environmentId: props.environmentId,
    input: {},
  });
  const savedResult = useAtomValue(queryAtom);
  const refreshSaved = useAtomRefresh(queryAtom);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const savedSecrets = selectEnvironmentQueryData(savedResult)?.secrets ?? NO_SAVED_NITRO_SECRETS;

  if (!props.reuseEnabled && savedSecrets.length === 0) return null;

  const removeOne = async (id: string) => {
    if (busyKey !== null) return;
    setBusyKey(id);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.deleteSavedSecretRequest,
      { environmentId: props.environmentId, input: { id } },
    );
    setBusyKey(null);
    if (result._tag === "Success") refreshSaved();
  };

  const clearAll = async () => {
    if (busyKey !== null) return;
    setBusyKey("__all__");
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.deleteSavedSecretRequest,
      { environmentId: props.environmentId, input: { all: true } },
    );
    setBusyKey(null);
    if (result._tag === "Success") refreshSaved();
  };

  return (
    <GroupedSection title={m(msg("Saved secrets"))}>
      {savedSecrets.length === 0 ? (
        <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
          <Text fontSize={14} color={theme.muted}>
            {m(msg("No saved secrets yet."))}
          </Text>
        </View>
      ) : (
        <>
          {savedSecrets.map((entry) => (
            <GroupedRow
              key={entry.id}
              title={entry.label}
              {...(entry.fieldNames && entry.fieldNames.length > 0
                ? { detail: entry.fieldNames.join(", ") }
                : {})}
              accessory={
                props.canWrite ? (
                  <Button
                    label={m(msg("Remove"))}
                    tone="text"
                    compact
                    disabled={busyKey !== null}
                    onPress={() => void removeOne(entry.id)}
                  />
                ) : undefined
              }
            />
          ))}
          {savedSecrets.length > 1 && props.canWrite ? (
            <ActionRow
              icon="trash"
              title={m(msg("Clear all"))}
              disabled={busyKey !== null}
              onPress={() => void clearAll()}
            />
          ) : null}
        </>
      )}
    </GroupedSection>
  );
}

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
              icon="server.rack"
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
              "Reports go to the S3 team. A report you ask for is shown to you first in a card, with an outline of recent turns. Turn on Include the conversation there to add the messages of the turns the report is about.",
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
  { mode: "off", title: msg("Off"), description: msg("Agents send no feedback to the S3 team.") },
  {
    mode: "on-request",
    title: msg("When I ask"),
    description: msg("When you ask, you see a short report and send it if you approve."),
  },
  {
    mode: "auto",
    title: msg("Automatic"),
    description: msg("Agents also report S3 Code problems they hit on their own."),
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
      title={
        props.single
          ? m(msg("Agent feedback"))
          : m(msg`Agent feedback · ${{ label: environment.label }}`)
      }
      {...(managed
        ? { footer: m(msg`Managed by ${{ organization: policy?.organization }}.`) }
        : {})}
    >
      {AGENT_FEEDBACK_CHOICES.map((choice) => (
        <ChoiceRow
          key={choice.mode}
          title={m(choice.title)}
          description={m(choice.description)}
          selected={mode === choice.mode}
          disabled={managed || !writable}
          onPress={() =>
            void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
              environmentId: environment.environmentId,
              input: { patch: { agentFeedback: { mode: choice.mode } } },
            })
          }
        />
      ))}
    </GroupedSection>
  );
}
