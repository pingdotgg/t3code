import { formatGeneratedBranchName } from "@t3tools/shared/git";
import { ArrowRightIcon, GitBranchIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { BranchNamingMode, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { InstructionsRow } from "./InstructionsRow";
import { SaveMark, useSaveFeedback } from "./SaveFeedback";
import { SettingsInset } from "./SettingsInset";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const MODES = {
  static: msg("Static prefix"),
  semantic: msg("Semantic prefix"),
  custom: msg("Custom instructions"),
} satisfies Record<BranchNamingMode, string>;

function BranchNameExamples({ search, timeout }: { search: string; timeout: string }) {
  const gt = useGT();
  const examples = [
    { message: gt`Add search to the sidebar`, branch: search },
    { message: gt`Fix the login timeout`, branch: timeout },
  ];
  return (
    <SettingsInset className="mt-3">
      <p className="text-xs text-muted-foreground">
        <T>How a first message could name its branch</T>
      </p>
      <ul className="space-y-3 text-sm">
        {examples.map(({ message, branch }) => (
          <li
            key={message}
            className="grid gap-1 sm:grid-cols-[minmax(0,2fr)_auto_minmax(0,3fr)] sm:items-center sm:gap-3"
          >
            <span>{message}</span>
            <ArrowRightIcon
              aria-hidden
              className="size-3.5 text-muted-foreground max-sm:hidden rtl:rotate-180"
            />
            <span className="flex min-w-0 items-start gap-2">
              <GitBranchIcon
                aria-hidden
                className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
              />
              <code dir="ltr" className="min-w-0 font-mono text-xs leading-5 wrap-anywhere">
                {branch}
              </code>
            </span>
          </li>
        ))}
      </ul>
    </SettingsInset>
  );
}

function BranchPrefixRow() {
  const gt = useGT();
  const saved = useScopedSettings().branchNamePrefix;
  const mixed = useScopedSettingsMixed(["branchNamePrefix"]);
  const updateSettings = useUpdateScopedSettings();
  const { status, track } = useSaveFeedback();
  const [draft, setDraft] = useState<string | null>(null);
  const save = (prefix: string) =>
    track(
      new Promise<boolean>((resolve) =>
        updateSettings(
          { branchNamePrefix: prefix },
          {
            onSaved: () => {
              setDraft((current) => (current?.trim() === prefix ? null : current));
              resolve(true);
            },
            onFailed: () => resolve(false),
          },
        ),
      ),
    );
  const commit = () => {
    if (draft === null) return;
    const prefix = draft.trim();
    if (!mixed && prefix === saved) {
      setDraft(null);
      track();
    } else save(prefix);
  };
  const example = (name: string) =>
    formatGeneratedBranchName(name, { mode: "static", prefix: draft ?? saved, instructions: "" });
  return (
    <SettingsRow
      serverScoped
      settingKeys={["branchNamePrefix"]}
      title={
        <>
          {gt`Branch prefix`}
          <SaveMark status={status} onRetry={draft === null ? undefined : commit} />
        </>
      }
      description={gt`Goes before every branch name. Leave empty for no prefix.`}
      resetAction={
        mixed || saved !== DEFAULT_SERVER_SETTINGS.branchNamePrefix ? (
          <SettingResetButton
            ariaLabel={gt`Reset branch prefix to default`}
            onClick={() => {
              setDraft(null);
              save(DEFAULT_SERVER_SETTINGS.branchNamePrefix);
            }}
          />
        ) : null
      }
      control={
        <Input
          size="sm"
          className="w-full sm:w-52"
          dir="ltr"
          aria-label={gt`Branch prefix`}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={
            mixed ? gt({ context: "values differ across targets" })`Mixed` : gt`No prefix`
          }
          value={draft ?? (mixed ? "" : saved)}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={commit}
        />
      }
    >
      {mixed && draft === null ? null : (
        <BranchNameExamples search={example("add-search")} timeout={example("fix-login-timeout")} />
      )}
    </SettingsRow>
  );
}

export function BranchNamingSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const updateSettings = useUpdateScopedSettings();
  const modeMixed = useScopedSettingsMixed(["branchNamingMode"]);
  const instructionsMixed = useScopedSettingsMixed(["branchNameInstructions"]);

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["branchNamingMode"]}
        {...searchableSetting("worktree-branch-naming")}
        description={
          !modeMixed && settings.branchNamingMode === "semantic"
            ? gt`The model picks a prefix that fits the work.`
            : gt`How a new worktree's branch is named from your first message.`
        }
        resetAction={
          settings.branchNamingMode !== DEFAULT_SERVER_SETTINGS.branchNamingMode || modeMixed ? (
            <SettingResetButton
              ariaLabel={gt`Reset branch naming to default`}
              onClick={() =>
                updateSettings({ branchNamingMode: DEFAULT_SERVER_SETTINGS.branchNamingMode })
              }
            />
          ) : null
        }
        control={
          <Select
            value={modeMixed ? null : settings.branchNamingMode}
            onValueChange={(value) => {
              if (BranchNamingMode.literals.includes(value as BranchNamingMode)) {
                updateSettings({ branchNamingMode: value as BranchNamingMode });
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Worktree branch naming`}>
              <SelectValue>
                {(value: BranchNamingMode | null) =>
                  value === null
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : m(MODES[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {BranchNamingMode.literals.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {m(MODES[mode])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      >
        {!modeMixed && settings.branchNamingMode === "semantic" ? (
          <BranchNameExamples search="feat/add-search" timeout="fix/login-timeout" />
        ) : null}
      </SettingsRow>
      {!modeMixed && settings.branchNamingMode === "static" ? (
        <BranchPrefixRow key={scopeKey} />
      ) : null}
      {!modeMixed && settings.branchNamingMode === "custom" ? (
        <InstructionsRow
          key={scopeKey}
          settingKeys={["branchNameInstructions"]}
          title={gt`Branch naming instructions`}
          description={gt`The model returns the whole branch name. Nothing is added before or after it.`}
          value={settings.branchNameInstructions}
          mixed={instructionsMixed}
          placeholder={gt`Use julius/ followed by the issue ID and a short description.`}
          resetLabel={gt`Reset branch naming instructions to default`}
          toPatch={(branchNameInstructions) => ({ branchNameInstructions })}
        />
      ) : null}
    </>
  );
}
