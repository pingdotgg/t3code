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
import { type Msg, msg } from "gt-i18n";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { alert, prompt } from "../../ui/uikit.ts";
import { ChoiceMenuRow, FieldRow, ScopedToggleRow, StatusRow } from "./controls.tsx";
import type { ScopedSettings } from "./useScopedSettingsTargets.ts";
import type { WorktreeTexts } from "./useWorktreeTexts.ts";

/** The folder new worktrees go in, as a row. */
export function WorktreeLocationRow(props: {
  readonly field: ReturnType<WorktreeTexts["field"]>;
  readonly page: ScopedSettings;
}) {
  const m = useMessages();
  const { field } = props;
  const { disabled, note } = props.page.availability(["worktreesDirectory"]);
  return (
    <FieldRow
      key={field.fieldKey}
      label={m(msg({ context: "folder new worktrees go in" })`Location`)}
      defaultValue={field.text}
      placeholder={
        field.mixed
          ? m(msg({ context: "values differ across targets" })`Mixed`)
          : m(msg({ context: "worktrees go in the T3 home folder" })`Default`)
      }
      verbatim
      disabled={disabled}
      {...(note === undefined ? {} : { line: note })}
      onChange={field.setText}
    />
  );
}

/** The ways to name a branch; the page's menu explains each. */
export const BRANCH_NAMING_CHOICES: ReadonlyArray<{
  readonly value: BranchNamingMode;
  readonly title: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    value: "static",
    title: msg("Static prefix"),
    description: msg("Add your prefix to the generated branch name."),
  },
  {
    value: "semantic",
    title: msg("Semantic prefix"),
    description: msg`Let the model choose ${{ examples: "feat/, fix/, refactor/" }}, or another prefix.`,
  },
  {
    value: "custom",
    title: msg("Custom instructions"),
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
  const m = useMessages();
  const { mode, texts } = props;
  const mixed = m(msg({ context: "values differ across targets" })`Mixed`);
  const prefix = texts.field("branchNamePrefix");
  const prefixState = props.page.availability(["branchNamePrefix"]);
  const instructions = texts.field("branchNameInstructions");
  const instructionsState = props.page.availability(["branchNameInstructions"]);
  const footer =
    mode === "static"
      ? m(
          msg`Use ${{ short: "t3" }} or ${{ slash: "t3/" }} for ${{ example: "t3/add-search" }}. Leave empty for no prefix.`,
        )
      : mode === "custom"
        ? m(msg("Append instructions to the naming prompt."))
        : undefined;
  return (
    <GroupedSection
      separated
      title={m(msg("Branch names"))}
      {...(footer === undefined ? {} : { footer })}
    >
      {props.children}
      {mode === "static" ? (
        <FieldRow
          key={`prefix:${prefix.fieldKey}`}
          label={m(msg({ context: "text before a branch name" })`Prefix`)}
          defaultValue={prefix.text}
          placeholder={prefix.mixed ? mixed : m(msg("No prefix"))}
          verbatim
          disabled={prefixState.disabled}
          {...(prefixState.note === undefined ? {} : { line: prefixState.note })}
          onChange={prefix.setText}
        />
      ) : null}
      {mode === "custom" ? (
        <FieldRow
          key={`instructions:${instructions.fieldKey}`}
          defaultValue={instructions.text}
          placeholder={
            instructions.mixed
              ? mixed
              : m(
                  msg`Use ${{ prefix: "julius/" }} followed by the issue ID and a short description.`,
                )
          }
          multiline
          disabled={instructionsState.disabled}
          {...(instructionsState.note === undefined ? {} : { line: instructionsState.note })}
          onChange={instructions.setText}
        />
      ) : null}
    </GroupedSection>
  );
}

const PROJECT_MODES = {
  inherit: msg({ context: "use the inherited value" })`Inherit`,
  off: msg({ context: "cleanup rule state" })`Off`,
  custom: msg({ context: "a project has its own cleanup rules" })`Custom`,
} satisfies Record<string, string | Msg>;

const OTHER_AGE = "other";

const KEEP_WHEN_CHOICES = (
  ["any-local-files", "uncommitted-changes", "tracked-changes"] as const
).map((id) => {
  const { label: title, description } = WORKTREE_KEEP_WHEN[id];
  return { id, title, description };
});

/** When worktrees are deleted by themselves: for the environments, or for the selected project. */
export function WorktreeCleanupSection(props: { readonly page: ScopedSettings }) {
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
  const title = m(msg("Delete worktrees"));
  if (!cleanup.supported) {
    return (
      <GroupedSection title={title}>
        <StatusRow title={m(msg("Cleanup rules"))} value={m(msg("Needs an update"))} />
      </GroupedSection>
    );
  }
  const { projectMode } = cleanup;
  const mixed = m(msg({ context: "values differ across targets" })`Mixed`);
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
    <ScopedToggleRow
      title={label}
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
  const askForAge = async (rule: WorktreeCleanupAgeRule, initialValue: string) => {
    const text = await prompt({
      title: m(msg("Days before deleting")),
      initialValue,
      confirmText: m(msg("Save")),
    });
    if (text === undefined) return;
    const days = parseWorktreeCleanupAge(rule, text);
    if (days !== null) save({ [rule]: days });
    else alert(m(msg("Enter a number of days")), "");
  };
  const age = (rule: WorktreeCleanupAgeRule, label: string) => {
    const state = ruleState(rule);
    const saved = sharedWorktreeCleanupRule(state.targets, rule);
    return (
      <ChoiceMenuRow
        label={label}
        options={[
          ...worktreeCleanupAges(rule, saved ?? null).map((days) => ({
            id: String(days),
            title: worktreeCleanupAgeLabel(days),
          })),
          { id: OTHER_AGE, title: msg({ context: "enter another number of days" })`Other…` },
        ]}
        selected={saved === undefined ? null : String(saved)}
        unselected={mixed}
        disabled={state.disabled}
        {...(state.note === undefined ? {} : { line: state.note })}
        onSelect={(id) => {
          if (id === OTHER_AGE) void askForAge(rule, saved == null ? "" : String(saved));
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
    <GroupedSection
      separated
      title={title}
      footer={
        showsKeep && keepWhen !== undefined
          ? m(WORKTREE_KEEP_WHEN[keepWhen].description)
          : m(msg("Branches and thread history are kept."))
      }
    >
      {projectSelected ? (
        <ChoiceMenuRow
          label={m(msg("Cleanup rules"))}
          options={(["inherit", "off", "custom"] as const).map((id) => ({
            id,
            title: PROJECT_MODES[id],
          }))}
          selected={projectMode}
          unselected={mixed}
          disabled={cleanupAvailability.disabled}
          {...(cleanupAvailability.note === undefined ? {} : { line: cleanupAvailability.note })}
          onSelect={(mode) => {
            if (mode === "inherit") void write({ worktreeCleanup: null });
            else if (mode === "off") write({ worktreeCleanup: { mode: "off" } });
            else write({ worktreeCleanup: { mode: "custom", rules: {} } });
          }}
        />
      ) : null}
      {showsRules ? toggle("worktreeOnDelete", m(msg("With deleted threads"))) : null}
      {showsRules ? toggle("worktreeOnMerge", m(msg("After merging"))) : null}
      {showsRules ? toggle("worktreeUnchanged", m(msg("Without changes"))) : null}
      {showsRules ? age("worktreeAfterDays", m(msg("Thread inactive"))) : null}
      {showsRules && cleanup.offersSettled
        ? age("worktreeSettledAfterDays", m(msg("Thread settled")))
        : null}
      {showsKeep ? (
        <ChoiceMenuRow
          label={m(msg("Keep if it has"))}
          options={KEEP_WHEN_CHOICES}
          selected={keepWhen ?? null}
          unselected={mixed}
          disabled={keep.disabled}
          {...(keep.note === undefined ? {} : { line: keep.note })}
          onSelect={(worktreeKeepWhen) => save({ worktreeKeepWhen })}
        />
      ) : null}
    </GroupedSection>
  );
}
