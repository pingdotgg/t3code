import { mixedSettingSwitch } from "@t3tools/client-runtime/scoped-switch";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import {
  describeWorktreeCleanup,
  parseWorktreeCleanupAge,
  WORKTREE_KEEP_WHEN,
  type WorktreeCleanupAgeRule,
  worktreeCleanupAgeLabel,
  worktreeCleanupAges,
} from "@t3tools/client-runtime/worktree-cleanup-settings";
import type { ServerSettingsPatch, WorktreeCleanupRules } from "@t3tools/contracts/settings";
import { type Msg, msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { alert, prompt } from "../../ui/uikit.ts";
import { FieldRow, StatusRow, ToggleRow, ValueRow } from "./controls.tsx";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** The typed location, saved from the header or on leaving the page. */
export function useWorktreeLocation(props: {
  /** Names what the text is saved to: another selection drops what was typed for the last one. */
  readonly targetsKey: string;
  /** Null when the targets differ. */
  readonly saved: string | null;
  readonly write: (patch: ServerSettingsPatch) => void;
}) {
  const { targetsKey, saved, write } = props;
  const [draft, setDraft] = useState<{
    readonly targetsKey: string;
    readonly over: string | null;
    readonly text: string;
  } | null>(null);
  const typed =
    draft !== null && draft.targetsKey === targetsKey && draft.over === saved ? draft.text : null;
  const changed = typed !== null && typed.trim() !== saved;
  const save = () => {
    if (changed) write({ worktreesDirectory: typed.trim() });
  };
  const saveRef = useRef(save);
  useLayoutEffect(() => {
    saveRef.current = save;
  });
  useEffect(() => () => saveRef.current(), []);
  return {
    /** Remounts the field, which holds its own text, when what it edits changes. */
    fieldKey: `${targetsKey}:${saved ?? "mixed"}`,
    /** What the field starts with: typed text outlives a dropped connection. */
    text: typed ?? saved ?? "",
    mixed: saved === null,
    changed,
    setText: (text: string) => setDraft({ targetsKey, over: saved, text }),
    save,
  };
}

export function WorktreeLocationSection(props: {
  readonly location: ReturnType<typeof useWorktreeLocation>;
  readonly managed: string | undefined;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const { location } = props;
  return (
    <GroupedSection
      title={m(msg("Worktree location"))}
      footer={props.managed ?? m(msg("Existing worktrees stay where they are."))}
    >
      <FieldRow
        key={location.fieldKey}
        defaultValue={location.text}
        placeholder={
          location.mixed
            ? m(msg({ context: "values differ across targets" })`Mixed`)
            : m(msg({ context: "worktrees go in the T3 home folder" })`Default`)
        }
        verbatim
        disabled={props.disabled}
        onChange={location.setText}
      />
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
  readonly write: (patch: ServerSettingsPatch) => void;
  /** Drops the project's own rules. */
  readonly onInherit: () => void;
}) {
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
    <ToggleRow
      title={label}
      value={isMixed(rule) ? null : rules[rule]}
      mixed={mixedSettingSwitch(
        props.targets,
        (settings) => resolveWorktreeCleanup(settings, null)[rule],
        m,
      )}
      disabled={disabledFor(rule)}
      onChange={(value) => save({ [rule]: value })}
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
            Object.entries(WORKTREE_KEEP_WHEN).map(([id, { label }]) => ({
              id,
              title: m(label),
              on: !isMixed("worktreeKeepWhen") && id === rules.worktreeKeepWhen,
            })),
            disabledFor("worktreeKeepWhen"),
            (id) => save({ worktreeKeepWhen: id as WorktreeCleanupRules["worktreeKeepWhen"] }),
          )
        : null}
    </GroupedSection>
  );
}
