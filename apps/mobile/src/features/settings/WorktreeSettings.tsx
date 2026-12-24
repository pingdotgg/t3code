import {
  describeWorktreeCleanup,
  parseWorktreeCleanupAge,
  WORKTREE_KEEP_WHEN,
  type WorktreeCleanupAgeRule,
  worktreeCleanupAgeLabel,
  worktreeCleanupAges,
} from "@t3tools/client-runtime/worktree-cleanup-settings";
import type { ServerSettingsPatch, WorktreeCleanupRules } from "@t3tools/contracts/settings";
import { type Msg, msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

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
  const saveOnLeave = useEffectEvent(save);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves the typed location to server settings when the page unmounts
  useEffect(() => () => saveOnLeave(), []);
  return {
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
  const gt = useGT();
  const { location } = props;
  return (
    <SettingsSection
      title={gt`Worktree location`}
      footer={props.managed ?? gt`Existing worktrees stay where they are.`}
    >
      <ListInputRow
        accessibilityLabel={gt`Worktree location`}
        keyboard="verbatim"
        value={location.text}
        onChangeText={location.setText}
        placeholder={
          location.mixed
            ? gt({ context: "values differ across targets" })`Mixed`
            : gt({ context: "worktrees go in the T3 home folder" })`Default`
        }
        disabled={props.disabled}
      />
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
  readonly write: (patch: ServerSettingsPatch) => void;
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
    <SettingsSwitchRow
      label={label}
      value={isMixed(rule) ? null : rules[rule]}
      disabled={disabledFor(rule)}
      onValueChange={(value) => save({ [rule]: value })}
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
        actions={
          disabledFor(rule)
            ? []
            : [
                ...worktreeCleanupAges(rule, saved ?? null).map((days) => ({
                  id: String(days),
                  title: m(worktreeCleanupAgeLabel(days)),
                  state: days === saved ? ("on" as const) : ("off" as const),
                })),
                { id: OTHER_AGE, title: gt({ context: "enter another number of days" })`Other…` },
              ]
        }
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
          actions={
            props.disabled || managed("worktreeCleanup") !== undefined
              ? []
              : (["inherit", "off", "custom"] as const).map((mode) => ({
                  id: mode,
                  title: m(PROJECT_MODES[mode]),
                  state: mode === projectMode ? ("on" as const) : ("off" as const),
                }))
          }
          onSelect={(mode) => {
            if (mode === "inherit") props.onInherit();
            else if (mode === "off") write({ worktreeCleanup: { mode: "off" } });
            else write({ worktreeCleanup: { mode: "custom", rules: {} } });
          }}
        />
      ) : null}
      {showsRules ? (
        <>
          {toggle("worktreeOnDelete", gt`With deleted threads`)}
          {toggle("worktreeOnMerge", gt`After merging`)}
          {toggle("worktreeUnchanged", gt`Without changes`)}
          {age("worktreeAfterDays", gt`Thread inactive`)}
          {cleanup.offersSettled ? age("worktreeSettledAfterDays", gt`Thread settled`) : null}
          {cleanup.offersKeepWhen ? (
            <SettingsSelectRow
              label={gt`Keep if it has`}
              value={
                isMixed("worktreeKeepWhen")
                  ? mixed
                  : m(WORKTREE_KEEP_WHEN[rules.worktreeKeepWhen].label)
              }
              actions={
                disabledFor("worktreeKeepWhen")
                  ? []
                  : Object.entries(WORKTREE_KEEP_WHEN).map(([id, { label }]) => ({
                      id,
                      title: m(label),
                      state:
                        !isMixed("worktreeKeepWhen") && id === rules.worktreeKeepWhen
                          ? ("on" as const)
                          : ("off" as const),
                    }))
              }
              onSelect={(id) =>
                save({ worktreeKeepWhen: id as WorktreeCleanupRules["worktreeKeepWhen"] })
              }
            />
          ) : null}
        </>
      ) : null}
    </SettingsSection>
  );
}
