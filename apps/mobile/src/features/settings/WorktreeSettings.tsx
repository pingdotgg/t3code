import {
  describeWorktreeCleanup,
  parseWorktreeCleanupAge,
  WORKTREE_KEEP_WHEN,
  type WorktreeCleanupAgeRule,
  worktreeCleanupAgeLabel,
  worktreeCleanupAges,
} from "@t3tools/client-runtime/worktree-cleanup-settings";
import { settingSwitch } from "@t3tools/client-runtime/scoped-switch";
import {
  searchNamesSetting,
  settingScopeNotice,
  settingSupport,
  settingSupportNotice,
} from "@t3tools/client-runtime/setting-support";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type {
  BranchNamingMode,
  ServerSettingsPatch,
  WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { type Msg, msg, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { useWorkspaceTabsSelector } from "../layout/workspace/WorkspaceTabsContext";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";
import { FAST_CHECKOUT_SEARCH_TERMS } from "./settings-search";
import type { WorktreeTexts } from "./useWorktreeTexts";

/** In place of the hidden switch, for someone whose settings search was for it. */
export function FastCheckoutNotice() {
  const gt = useGT();
  const m = useMessages();
  const query = useWorkspaceTabsSelector((state) => state.tabs.settings.query) ?? "";
  const { availableTargets, selectedTargets, selectOnly, selectProject } =
    useSettingsEnvironmentFilter();
  if (
    !searchNamesSetting(
      query,
      gt`Worktrees`,
      FAST_CHECKOUT_SEARCH_TERMS.map((term) => m(term)),
    )
  )
    return null;
  const { eligibleEnvironmentIds, isTargetAvailable } = settingSupport(
    availableTargets,
    selectedTargets,
    "fastWorktreeCheckout",
  );
  const title = gt`Fast worktree checkout`;
  return (
    <View className="gap-3">
      <Text className="px-4 text-sm text-foreground-muted">
        {m(
          isTargetAvailable
            ? settingScopeNotice(title)
            : settingSupportNotice(title, eligibleEnvironmentIds.length),
        )}
      </Text>
      {eligibleEnvironmentIds.length > 0 ? (
        <SettingsSection>
          {availableTargets
            .filter(({ environmentId }) => eligibleEnvironmentIds.includes(environmentId))
            .map((entry) => (
              <ListRow
                key={entry.environmentId}
                icon={
                  ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(entry.serverConfig)]
                }
                label={entry.label}
                description={entry.displayUrl ?? undefined}
                onPress={() => {
                  selectProject(null);
                  selectOnly(entry.environmentId);
                }}
              />
            ))}
        </SettingsSection>
      ) : null}
    </View>
  );
}

/** The folder new worktrees go in, as a row. */
export function WorktreeLocationRow(props: {
  readonly field: ReturnType<WorktreeTexts["field"]>;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  return (
    <ListInputRow
      label={gt({ context: "folder new worktrees go in" })`Location`}
      accessibilityLabel={gt`Worktree location`}
      keyboard="verbatim"
      value={props.field.text}
      onChangeText={props.field.setText}
      placeholder={
        props.field.mixed
          ? gt({ context: "values differ across targets" })`Mixed`
          : gt({ context: "worktrees go in the T3 home folder" })`Default`
      }
      disabled={props.disabled}
    />
  );
}

/** The ways to name a branch; the page's menu explains each. */
export const BRANCH_NAMING_CHOICES: ReadonlyArray<{
  readonly mode: BranchNamingMode;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    mode: "static",
    label: msg("Static prefix"),
    description: msg("Add your prefix to the generated branch name."),
  },
  {
    mode: "semantic",
    label: msg("Semantic prefix"),
    description: msg`Let the model choose ${{ examples: "feat/, fix/, refactor/" }}, or another prefix.`,
  },
  {
    mode: "custom",
    label: msg("Custom instructions"),
    description: msg("Generate the complete name with no added prefix or suffix."),
  },
];

/** How branches are named, with the text only the chosen way uses. */
export function BranchNamesSection(props: {
  readonly children: ReactNode;
  readonly mode: BranchNamingMode | null;
  readonly texts: WorktreeTexts;
  readonly managed: string | undefined;
  /** Per setting, since a policy can lock one and leave the other to the user. */
  readonly disabled: Readonly<Record<"prefix" | "instructions", boolean>>;
}) {
  const gt = useGT();
  const { mode, texts } = props;
  const mixed = gt({ context: "values differ across targets" })`Mixed`;
  const prefix = texts.field("branchNamePrefix");
  const instructions = texts.field("branchNameInstructions");
  return (
    <SettingsSection
      separated
      title={gt`Branch names`}
      footer={
        props.managed ??
        (mode === "static"
          ? gt`Use ${{ short: "t3" }} or ${{ slash: "t3/" }} for ${{ example: "t3/add-search" }}. Leave empty for no prefix.`
          : mode === "custom"
            ? gt`Append instructions to the naming prompt.`
            : undefined)
      }
    >
      {props.children}
      {mode === "static" ? (
        <ListInputRow
          label={gt({ context: "text before a branch name" })`Prefix`}
          accessibilityLabel={gt`Branch prefix`}
          keyboard="verbatim"
          value={prefix.text}
          onChangeText={prefix.setText}
          placeholder={prefix.mixed ? mixed : gt`No prefix`}
          disabled={props.disabled.prefix}
        />
      ) : null}
      {mode === "custom" ? (
        <ListInputRow
          accessibilityLabel={gt`Branch naming instructions`}
          multiline
          value={instructions.text}
          onChangeText={instructions.setText}
          placeholder={
            instructions.mixed
              ? mixed
              : gt`Use ${{ prefix: "julius/" }} followed by the issue ID and a short description.`
          }
          disabled={props.disabled.instructions}
        />
      ) : null}
    </SettingsSection>
  );
}

const PROJECT_MODES = {
  inherit: msg({ context: "use the inherited value" })`Inherit`,
  off: msg({ context: "cleanup rule state" })`Off`,
  custom: msg({ context: "a project has its own cleanup rules" })`Custom`,
} satisfies Record<string, string | Msg>;

const OTHER_AGE = "other";

/** When worktrees are deleted by themselves: for the environments, or for the selected project. */
export function WorktreeCleanupSection(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly projectSelected: boolean;
  readonly disabled: boolean;
  readonly managed: (...paths: string[]) => string | undefined;
  readonly write: (patch: ServerSettingsPatch) => unknown;
  /** Drops the project's own rules. */
  readonly onInherit: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { projectSelected, managed, write } = props;
  const cleanup = describeWorktreeCleanup(
    props.targets.map(({ environment, projectId, settings, sources }) => ({
      projectId,
      settings,
      sources,
      capabilities: environment.serverConfig.environment.capabilities,
    })),
  );
  if (cleanup === null) return null;
  const title = gt`Delete worktrees`;
  if (!cleanup.supported) {
    return (
      <SettingsSection title={title}>
        <ListRowLayout label={gt`Cleanup rules`} detail={gt`Needs an update`} disabled />
      </SettingsSection>
    );
  }
  const { rules, isMixed, projectMode } = cleanup;
  const mixed = gt({ context: "values differ across targets" })`Mixed`;
  const save = (patch: Partial<WorktreeCleanupRules>) =>
    write(
      projectSelected
        ? { worktreeCleanup: { mode: "custom", rules: patch } }
        : { storageCleanup: patch },
    );
  const lockOf = (rule: keyof WorktreeCleanupRules) =>
    projectSelected
      ? managed("worktreeCleanup")
      : managed("worktreeCleanup", `storageCleanup.${rule}`);
  const disabledFor = (rule: keyof WorktreeCleanupRules) =>
    props.disabled || lockOf(rule) !== undefined;
  const toggle = (
    rule: "worktreeOnDelete" | "worktreeOnMerge" | "worktreeUnchanged",
    label: string,
  ) => (
    <ScopedSwitchRow
      label={label}
      state={{
        ...settingSwitch(
          props.targets,
          (settings) => resolveWorktreeCleanup(settings, null)[rule],
          lockOf(rule),
          m,
        ),
        disabled: disabledFor(rule),
      }}
      saving={false}
      onChange={(value) => save({ [rule]: value })}
    />
  );
  const age = (rule: WorktreeCleanupAgeRule, label: string) => {
    const saved = isMixed(rule) ? undefined : rules[rule];
    const askForAge = (initialValue: string) =>
      void Dialog.prompt({
        title: gt`Days before deleting`,
        initialValue,
        confirmText: gt`Save`,
        onConfirm: (text) => {
          const days = parseWorktreeCleanupAge(rule, text);
          if (days !== null) save({ [rule]: days });
          else Dialog.alert(gt`Enter a number of days`);
        },
      });
    return (
      <SettingsSelectRow
        label={label}
        value={saved === undefined ? mixed : m(worktreeCleanupAgeLabel(saved))}
        disabled={disabledFor(rule)}
        actions={[
          ...worktreeCleanupAges(rule, saved ?? null).map((days) => ({
            id: String(days),
            title: m(worktreeCleanupAgeLabel(days)),
            state: days === saved ? ("on" as const) : ("off" as const),
          })),
          { id: OTHER_AGE, title: gt({ context: "enter another number of days" })`Other…` },
        ]}
        onSelect={(id) => {
          if (id === OTHER_AGE) askForAge(saved == null ? "" : String(saved));
          else save({ [rule]: id === "null" ? null : Number(id) });
        }}
      />
    );
  };
  const showsRules = !projectSelected || projectMode === "custom";
  const showsKeep = showsRules && cleanup.offersKeepWhen;
  const lock =
    managed("worktreeCleanup") ??
    (projectSelected
      ? undefined
      : managed(...Object.keys(rules).map((rule) => `storageCleanup.${rule}`)));
  return (
    <SettingsSection
      separated
      title={title}
      footer={
        lock ??
        (showsKeep && !isMixed("worktreeKeepWhen")
          ? m(WORKTREE_KEEP_WHEN[rules.worktreeKeepWhen].description)
          : gt`Branches and thread history are kept.`)
      }
    >
      {projectSelected ? (
        <SettingsSelectRow
          label={gt`Cleanup rules`}
          value={projectMode === null ? mixed : m(PROJECT_MODES[projectMode])}
          disabled={props.disabled || managed("worktreeCleanup") !== undefined}
          actions={(["inherit", "off", "custom"] as const).map((mode) => ({
            id: mode,
            title: m(PROJECT_MODES[mode]),
            state: mode === projectMode ? ("on" as const) : ("off" as const),
          }))}
          onSelect={(mode) => {
            if (mode === "inherit") props.onInherit();
            else if (mode === "off") write({ worktreeCleanup: { mode: "off" } });
            else write({ worktreeCleanup: { mode: "custom", rules: {} } });
          }}
        />
      ) : null}
      {showsRules ? toggle("worktreeOnDelete", gt`With deleted threads`) : null}
      {showsRules ? toggle("worktreeOnMerge", gt`After merging`) : null}
      {showsRules ? toggle("worktreeUnchanged", gt`Without changes`) : null}
      {showsRules ? age("worktreeAfterDays", gt`Thread inactive`) : null}
      {showsRules && cleanup.offersSettled
        ? age("worktreeSettledAfterDays", gt`Thread settled`)
        : null}
      {showsKeep ? (
        <SettingsSelectRow
          label={gt`Keep if it has`}
          value={
            isMixed("worktreeKeepWhen")
              ? mixed
              : m(WORKTREE_KEEP_WHEN[rules.worktreeKeepWhen].label)
          }
          disabled={disabledFor("worktreeKeepWhen")}
          actions={Object.entries(WORKTREE_KEEP_WHEN).map(([id, { label, description }]) => ({
            id,
            title: m(label),
            subtitle: m(description),
            state:
              !isMixed("worktreeKeepWhen") && id === rules.worktreeKeepWhen
                ? ("on" as const)
                : ("off" as const),
          }))}
          onSelect={(id) =>
            save({ worktreeKeepWhen: id as WorktreeCleanupRules["worktreeKeepWhen"] })
          }
        />
      ) : null}
    </SettingsSection>
  );
}
