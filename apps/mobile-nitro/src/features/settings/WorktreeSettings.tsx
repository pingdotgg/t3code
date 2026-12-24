import { SettingSwitch, type SettingsPageWrites } from "./SettingSwitch.tsx";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import {
  describeWorktreeCleanup,
  parseWorktreeCleanupAge,
  WORKTREE_KEEP_WHEN,
  type WorktreeCleanupAgeRule,
  worktreeCleanupAgeLabel,
  worktreeCleanupAges,
} from "@t3tools/client-runtime/worktree-cleanup-settings";
import type {
  BranchNamingMode,
  ServerSettingsPatch,
  WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import { type Msg, msg } from "gt-i18n";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { alert, prompt } from "../../ui/uikit.ts";
import { FieldRow, StatusRow, ValueRow } from "./controls.tsx";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";
import type { WorktreeTexts } from "./useWorktreeTexts.ts";

/** The folder new worktrees go in, as a row. */
export function WorktreeLocationRow(props: {
  readonly field: ReturnType<WorktreeTexts["field"]>;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const { field } = props;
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
      disabled={props.disabled}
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
  readonly managed: string | undefined;
  /** Per setting, since a policy can lock one and leave the other to the user. */
  readonly disabled: Readonly<Record<"prefix" | "instructions", boolean>>;
}) {
  const m = useMessages();
  const { mode, texts } = props;
  const mixed = m(msg({ context: "values differ across targets" })`Mixed`);
  const prefix = texts.field("branchNamePrefix");
  const instructions = texts.field("branchNameInstructions");
  const footer =
    props.managed ??
    (mode === "static"
      ? m(
          msg`Use ${{ short: "t3" }} or ${{ slash: "t3/" }} for ${{ example: "t3/add-search" }}. Leave empty for no prefix.`,
        )
      : mode === "custom"
        ? m(msg("Append instructions to the naming prompt."))
        : undefined);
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
          disabled={props.disabled.prefix}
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
          disabled={props.disabled.instructions}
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

/** When worktrees are deleted by themselves: for the environments, or for the selected project. */
export function WorktreeCleanupSection(props: {
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly projectSelected: boolean;
  readonly disabled: boolean;
  readonly managed: (...paths: string[]) => string | undefined;
  readonly page: SettingsPageWrites;
  /** Drops the project's own rules. */
  readonly onInherit: () => void;
}) {
  const m = useMessages();
  const { projectSelected, managed, page } = props;
  const { write } = page;
  const cleanup = describeWorktreeCleanup(
    props.targets.map(({ environment, projectId, settings, sources }) => ({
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
  const { rules, isMixed, projectMode } = cleanup;
  const mixed = m(msg({ context: "values differ across targets" })`Mixed`);
  const patchOf = (patch: Partial<WorktreeCleanupRules>): ServerSettingsPatch =>
    projectSelected
      ? { worktreeCleanup: { mode: "custom", rules: patch } }
      : { storageCleanup: patch };
  const save = (patch: Partial<WorktreeCleanupRules>) => write(patchOf(patch));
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
    <SettingSwitch
      page={page}
      setting={projectSelected ? "worktreeCleanup" : "storageCleanup"}
      isOn={(settings) => resolveWorktreeCleanup(settings, null)[rule]}
      patch={(on) => patchOf({ [rule]: on })}
      title={label}
      disabled={disabledFor(rule)}
    />
  );
  const select = (
    label: string,
    value: string,
    items: ReadonlyArray<Omit<MenuItem, "group">>,
    disabled: boolean,
    onSelect: (id: string) => void,
  ) => (
    <ValueRow
      label={label}
      value={value}
      chevron="down"
      disabled={disabled}
      menu={
        <MenuOverlay
          accessibilityTitle={`${label}, ${value}`}
          items={items.map((item) => ({ ...item, group: "" }))}
          onSelect={onSelect}
        />
      }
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
    const saved = isMixed(rule) ? undefined : rules[rule];
    return select(
      label,
      saved === undefined ? mixed : m(worktreeCleanupAgeLabel(saved)),
      [
        ...worktreeCleanupAges(rule, saved ?? null).map((days) => ({
          id: String(days),
          title: m(worktreeCleanupAgeLabel(days)),
          on: days === saved,
        })),
        {
          id: OTHER_AGE,
          title: m(msg({ context: "enter another number of days" })`Other…`),
          on: false,
        },
      ],
      disabledFor(rule),
      (id) => {
        if (id === OTHER_AGE) void askForAge(rule, saved == null ? "" : String(saved));
        else save({ [rule]: id === "null" ? null : Number(id) });
      },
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
    <GroupedSection
      separated
      title={title}
      footer={
        lock ??
        (showsKeep && !isMixed("worktreeKeepWhen")
          ? m(WORKTREE_KEEP_WHEN[rules.worktreeKeepWhen].description)
          : m(msg("Branches and thread history are kept.")))
      }
    >
      {projectSelected
        ? select(
            m(msg("Cleanup rules")),
            projectMode === null ? mixed : m(PROJECT_MODES[projectMode]),
            (["inherit", "off", "custom"] as const).map((mode) => ({
              id: mode,
              title: m(PROJECT_MODES[mode]),
              on: mode === projectMode,
            })),
            props.disabled || managed("worktreeCleanup") !== undefined,
            (mode) => {
              if (mode === "inherit") props.onInherit();
              else if (mode === "off") write({ worktreeCleanup: { mode: "off" } });
              else write({ worktreeCleanup: { mode: "custom", rules: {} } });
            },
          )
        : null}
      {showsRules ? toggle("worktreeOnDelete", m(msg("With deleted threads"))) : null}
      {showsRules ? toggle("worktreeOnMerge", m(msg("After merging"))) : null}
      {showsRules ? toggle("worktreeUnchanged", m(msg("Without changes"))) : null}
      {showsRules ? age("worktreeAfterDays", m(msg("Thread inactive"))) : null}
      {showsRules && cleanup.offersSettled
        ? age("worktreeSettledAfterDays", m(msg("Thread settled")))
        : null}
      {showsKeep
        ? select(
            m(msg("Keep if it has")),
            isMixed("worktreeKeepWhen")
              ? mixed
              : m(WORKTREE_KEEP_WHEN[rules.worktreeKeepWhen].label),
            Object.entries(WORKTREE_KEEP_WHEN).map(([id, { label, description }]) => ({
              id,
              title: m(label),
              subtitle: m(description),
              on: !isMixed("worktreeKeepWhen") && id === rules.worktreeKeepWhen,
            })),
            disabledFor("worktreeKeepWhen"),
            (id) => save({ worktreeKeepWhen: id as WorktreeCleanupRules["worktreeKeepWhen"] }),
          )
        : null}
    </GroupedSection>
  );
}
