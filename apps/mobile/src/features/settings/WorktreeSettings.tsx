import {
  describeWorktreeCleanup,
  parseWorktreeCleanupAge,
  sharedWorktreeCleanupRule,
  WORKTREE_KEEP_WHEN,
  type WorktreeCleanupAgeRule,
  worktreeCleanupAgeLabel,
  worktreeCleanupAges,
} from "@t3tools/client-runtime/worktree-cleanup-settings";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { settingSwitchTargets } from "@t3tools/client-runtime/setting-switch";
import type { BranchNamingMode, WorktreeCleanupRules } from "@t3tools/contracts/settings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { type Msg, msg, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import type { ScopedSettings } from "./useScopedSettingsTargets";
import type { WorktreeTexts } from "./useWorktreeTexts";

/** The folder new worktrees go in, as a row. */
export function WorktreeLocationRow(props: {
  readonly field: ReturnType<WorktreeTexts["field"]>;
  readonly page: ScopedSettings;
}) {
  const gt = useGT();
  const { disabled, note } = props.page.availability(["worktreesDirectory"]);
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
      disabled={disabled}
      description={note}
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
  readonly page: ScopedSettings;
}) {
  const gt = useGT();
  const { mode, texts } = props;
  const mixed = gt({ context: "values differ across targets" })`Mixed`;
  const prefix = texts.field("branchNamePrefix");
  const prefixState = props.page.availability(["branchNamePrefix"]);
  const instructions = texts.field("branchNameInstructions");
  const instructionsState = props.page.availability(["branchNameInstructions"]);
  return (
    <SettingsSection
      separated
      title={gt`Branch names`}
      footer={
        mode === "static"
          ? gt`Use ${{ short: "t3" }} or ${{ slash: "t3/" }} for ${{ example: "t3/add-search" }}. Leave empty for no prefix.`
          : mode === "custom"
            ? gt`Append instructions to the naming prompt.`
            : undefined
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
          disabled={prefixState.disabled}
          description={prefixState.note}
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
          disabled={instructionsState.disabled}
          description={instructionsState.note}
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
export function WorktreeCleanupSection(props: { readonly page: ScopedSettings }) {
  const gt = useGT();
  const m = useMessages();
  const { access, availability, projectSelected, targets, write } = props.page;
  const cleanupAvailability = availability(["worktreeCleanup"]);
  const cleanup = describeWorktreeCleanup(
    cleanupAvailability.targets.map(({ environment, projectId, settings, sources }) => ({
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
  const { projectMode } = cleanup;
  const mixed = gt({ context: "values differ across targets" })`Mixed`;
  const save = (patch: Partial<WorktreeCleanupRules>) =>
    write(
      projectSelected
        ? { worktreeCleanup: { mode: "custom", rules: patch } }
        : { storageCleanup: patch },
    );
  const pathOf = (rule: keyof WorktreeCleanupRules) =>
    projectSelected ? "worktreeCleanup" : `storageCleanup.${rule}`;
  const ruleState = (rule: keyof WorktreeCleanupRules) => availability([pathOf(rule)]);
  const toggle = (
    rule: "worktreeOnDelete" | "worktreeOnMerge" | "worktreeUnchanged",
    label: string,
  ) => (
    <ScopedSwitchRow
      label={label}
      state={scopedSwitch(
        settingSwitchTargets(
          targets,
          [pathOf(rule)],
          (settings) => resolveWorktreeCleanup(settings, null)[rule],
          access,
          m,
        ),
        m,
      )}
      saving={false}
      onChange={(value) => save({ [rule]: value })}
    />
  );
  const age = (rule: WorktreeCleanupAgeRule, label: string) => {
    const state = ruleState(rule);
    const saved = sharedWorktreeCleanupRule(state.targets, rule);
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
        disabled={state.disabled}
        description={state.note}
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
  const keep = ruleState("worktreeKeepWhen");
  const keepWhen = sharedWorktreeCleanupRule(keep.targets, "worktreeKeepWhen");
  return (
    <SettingsSection
      separated
      title={title}
      footer={
        showsKeep && keepWhen !== undefined
          ? m(WORKTREE_KEEP_WHEN[keepWhen].description)
          : gt`Branches and thread history are kept.`
      }
    >
      {projectSelected ? (
        <SettingsSelectRow
          label={gt`Cleanup rules`}
          value={projectMode === null ? mixed : m(PROJECT_MODES[projectMode])}
          disabled={cleanupAvailability.disabled}
          description={cleanupAvailability.note}
          actions={(["inherit", "off", "custom"] as const).map((mode) => ({
            id: mode,
            title: m(PROJECT_MODES[mode]),
            state: mode === projectMode ? ("on" as const) : ("off" as const),
          }))}
          onSelect={(mode) => {
            if (mode === "inherit") void write({ worktreeCleanup: null });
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
          value={keepWhen === undefined ? mixed : m(WORKTREE_KEEP_WHEN[keepWhen].label)}
          disabled={keep.disabled}
          description={keep.note}
          actions={Object.entries(WORKTREE_KEEP_WHEN).map(([id, { label, description }]) => ({
            id,
            title: m(label),
            subtitle: m(description),
            state: id === keepWhen ? ("on" as const) : ("off" as const),
          }))}
          onSelect={(id) =>
            save({ worktreeKeepWhen: id as WorktreeCleanupRules["worktreeKeepWhen"] })
          }
        />
      ) : null}
    </SettingsSection>
  );
}
