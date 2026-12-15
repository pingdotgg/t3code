import { hostAdmissionCounts } from "@t3tools/client-runtime/host-admission-presentation";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  BranchNamingMode,
  DEFAULT_MAX_RUNNING_TURNS,
  DEFAULT_POSSIBLY_STUCK_AFTER_HOURS,
  DEFAULT_SERVER_SETTINGS,
  MAX_MAX_RUNNING_TURNS,
  MAX_POSSIBLY_STUCK_AFTER_HOURS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_MAX_RUNNING_TURNS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type EnvironmentId,
  type ProjectScopedServerSettingKey,
  type ResponseStreamingMode,
  type RuntimeMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadEnvMode,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import { msg, part, plural, type Msg } from "gt-i18n";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { ServerSettingsPage, SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { prompt } from "../../ui/uikit.ts";
import { ChoiceRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import {
  type SettingsTarget,
  useSettingsEnvironmentMenu,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";
import {
  clampWholeNumber,
  managedSettingReason,
  planAutoSettleSettingsSync,
  planMobileScopedSettingsClear,
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
  uniformMobileSetting,
} from "./scopedServerSettings.ts";
import { SourceControlSections } from "./SourceControlScreens.tsx";

export const SERVER_SETTINGS_TITLES: Record<ServerSettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Threads`,
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

const PAGE_PROJECT_KEYS: Record<ServerSettingsPage, readonly ProjectScopedServerSettingKey[]> = {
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

/** A whole-number stepper; tapping the value asks for one, clamped to `min`..`max`. */
function StepperField(props: {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly label: string;
  readonly promptTitle: string;
  readonly disabled: boolean;
  readonly onValueChange: (value: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const clamp = (value: number) => clampWholeNumber(value, props.min, props.max);
  const canDecrease = !props.disabled && props.value > props.min;
  const canIncrease = !props.disabled && props.value < props.max;
  const enterValue = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: props.promptTitle,
      initialValue: String(props.value),
      confirmText: m(msg("Save")),
    });
    if (raw === undefined) return;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return;
    const clamped = clamp(parsed);
    if (clamped !== props.value) props.onValueChange(clamped);
  };
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Pressable
        onPress={() => {
          if (canDecrease) props.onValueChange(clamp(props.value - 1));
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canDecrease ? 1 : 0.4 }}
      >
        <Icon name="minus" size={14} color={theme.foreground} />
      </Pressable>
      <Pressable
        onPress={() => void enterValue()}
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
          {props.label}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => {
          if (canIncrease) props.onValueChange(clamp(props.value + 1));
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canIncrease ? 1 : 0.4 }}
      >
        <Icon name="plus" size={14} color={theme.foreground} />
      </Pressable>
    </View>
  );
}

/** A settings row with a title on the left and a stepper on the right. */
function StepperRow(props: { readonly title: string; readonly children: ReactNode }) {
  const theme = useTheme();
  return (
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
      <Text fontSize={17} color={theme.foreground} numberOfLines={2} layout={{ flex: 1 }}>
        {props.title}
      </Text>
      {props.children}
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

export function ServerSettingsScreen() {
  const { page } = useRoute().params as SettingsRoutes["ServerSettings"];
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const theme = useTheme();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsScopeFilter();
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
  const canWrite =
    targets.length > 0 &&
    targets.every((target) =>
      readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
    );
  const pending = pendingWrites > 0;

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
        <SettingsPage>
          <Note>
            {projectSelected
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
  const stuckHours =
    autoSettleRef?.settings.possiblyStuckAfterHours ?? DEFAULT_POSSIBLY_STUCK_AFTER_HOURS;
  // The cap and pacing belong to one host, so they show only while it alone is selected.
  const hostCapacity =
    !projectSelected &&
    displayTargets.length === 1 &&
    reference.environment.serverConfig.environment.capabilities.hostAdmission === true
      ? (() => {
          const { settings } = reference;
          const admission = reference.environment.serverConfig.hostAdmission;
          // The server republishes counts only while a setting is on, so they go stale once both are off.
          const counts =
            admission !== undefined &&
            (settings.paceNewTurnsByHostLoad || settings.maxRunningTurns !== null)
              ? hostAdmissionCounts(admission, m)
              : null;
          return { settings, counts };
        })()
      : null;

  return (
    <View layout={{ flex: 1 }}>
      {navBar}
      <SettingsPage>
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
            {choices("defaultThreadEnvMode", m(msg("Default workspace")), WORKSPACE_CHOICES, true)}
            {choices("defaultRuntimeMode", m(msg("Default permissions")), RUNTIME_MODE_CHOICES)}
            {choices("responseStreamingMode", m(msg("Response streaming")), STREAMING_CHOICES)}
            <GroupedSection title={m(msg("Preview browser"))}>
              {toggle(
                "enableAgentBrowserAccess",
                m(msg("Agent browser access")),
                m(msg("Allow agents to use the in-app preview browser.")),
              )}
            </GroupedSection>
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
            {!projectSelected && autoSettleRef !== null ? (
              <GroupedSection
                title={m(msg("Possibly stuck"))}
                footer={
                  managed("possiblyStuckAfterHours") ??
                  m(
                    msg(
                      "A thread whose last turn ended while background work kept running this long is listed under Possibly stuck. Pull request watches never count. 0 turns it off.",
                    ),
                  )
                }
              >
                <StepperRow title={m(msg("Mark threads as possibly stuck after"))}>
                  <StepperField
                    value={stuckHours}
                    min={0}
                    max={MAX_POSSIBLY_STUCK_AFTER_HOURS}
                    label={
                      stuckHours === 0
                        ? m(msg({ context: "setting disabled" })`Off`)
                        : m(
                            msg`${plural(
                              { count: stuckHours },
                              {
                                one: part`${{ count: stuckHours }} hour`,
                                other: part`${{ count: stuckHours }} hours`,
                              },
                            )}`,
                          )
                    }
                    promptTitle={m(msg("Hours before a thread is marked possibly stuck"))}
                    disabled={disabledFor("possiblyStuckAfterHours")}
                    onValueChange={(value) => write({ possiblyStuckAfterHours: value })}
                  />
                </StepperRow>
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
                  <StepperRow title={m(msg("Inactive days"))}>
                    <StepperField
                      value={afterDays}
                      min={MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
                      max={MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
                      label={m(
                        msg`${plural(
                          { count: afterDays },
                          {
                            one: part`${{ count: afterDays }} day`,
                            other: part`${{ count: afterDays }} days`,
                          },
                        )}`,
                      )}
                      promptTitle={m(msg("Days before auto-settle"))}
                      disabled={disabledFor("sidebarAutoSettleAfterDays")}
                      onValueChange={(value) => write({ sidebarAutoSettleAfterDays: value })}
                    />
                  </StepperRow>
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
            {hostCapacity !== null ? (
              <GroupedSection title={m(msg("Host capacity"))}>
                <ToggleRow
                  title={m(msg("Pace new turns by host load"))}
                  description={
                    managed("paceNewTurnsByHostLoad") ??
                    m(
                      msg(
                        "Holds new turns while memory is critically low and starts them one at a time while the host is busy.",
                      ),
                    )
                  }
                  value={hostCapacity.settings.paceNewTurnsByHostLoad}
                  disabled={disabledFor("paceNewTurnsByHostLoad")}
                  onChange={(value) => write({ paceNewTurnsByHostLoad: value })}
                />
                <ToggleRow
                  title={m(msg("Limit running turns"))}
                  description={
                    managed("maxRunningTurns") ??
                    hostCapacity.counts ??
                    m(
                      msg(
                        "Further turns wait until a running one finishes. Running turns are never paused.",
                      ),
                    )
                  }
                  value={hostCapacity.settings.maxRunningTurns !== null}
                  disabled={disabledFor("maxRunningTurns")}
                  onChange={(value) =>
                    write({ maxRunningTurns: value ? DEFAULT_MAX_RUNNING_TURNS : null })
                  }
                />
                {hostCapacity.settings.maxRunningTurns !== null ? (
                  <StepperRow title={m(msg("Maximum running turns"))}>
                    <StepperField
                      value={hostCapacity.settings.maxRunningTurns}
                      min={MIN_MAX_RUNNING_TURNS}
                      max={MAX_MAX_RUNNING_TURNS}
                      label={m(
                        msg`${plural(
                          { count: hostCapacity.settings.maxRunningTurns },
                          {
                            one: part`${{ count: hostCapacity.settings.maxRunningTurns }} turn`,
                            other: part`${{ count: hostCapacity.settings.maxRunningTurns }} turns`,
                          },
                        )}`,
                      )}
                      promptTitle={m(msg("Maximum running turns"))}
                      disabled={disabledFor("maxRunningTurns")}
                      onValueChange={(value) => write({ maxRunningTurns: value })}
                    />
                  </StepperRow>
                ) : null}
              </GroupedSection>
            ) : null}
          </>
        ) : null}

        {page === "source-control" ? (
          <>
            {!projectSelected && firstTarget !== null ? (
              <SourceControlSections
                target={firstTarget}
                canWrite={canWrite}
                issues={
                  <GroupedSection title={m(msg({ context: "settings section heading" })`Issues`)}>
                    {toggle(
                      "gitHostIssuesEnabled",
                      m(msg("Issues from git hosts")),
                      m(
                        msg(
                          "List issues from GitHub, GitLab, Azure DevOps, Forgejo and Bitbucket in Issues. Off, Issues shows only Linear and opens on its teams; those hosts are not queried for the list. Agents can still read them.",
                        ),
                      ),
                    )}
                  </GroupedSection>
                }
              />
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
  return (
    <>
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
    </>
  );
}
