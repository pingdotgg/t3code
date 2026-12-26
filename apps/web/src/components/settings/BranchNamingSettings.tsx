import { msg, useGT, useMessages } from "gt-react";
import { useRef } from "react";
import { BranchNamingMode, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { InstructionsRow } from "./InstructionsRow";
import { SaveMark, useSaveFeedback } from "./SaveFeedback";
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

export function BranchNamingSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const prefixEdited = useRef(false);
  const prefixSave = useSaveFeedback();
  const updateSettings = useUpdateScopedSettings();
  const modeMixed = useScopedSettingsMixed(["branchNamingMode"]);
  const prefixMixed = useScopedSettingsMixed(["branchNamePrefix"]);
  const instructionsMixed = useScopedSettingsMixed(["branchNameInstructions"]);

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["branchNamingMode"]}
        {...searchableSetting("worktree-branch-naming")}
        description={
          !modeMixed && settings.branchNamingMode === "semantic"
            ? gt`The model picks a prefix that fits the work, such as feat/add-search or fix/login-timeout.`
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
      />
      {!modeMixed && settings.branchNamingMode === "static" ? (
        <SettingsRow
          serverScoped
          settingKeys={["branchNamePrefix"]}
          title={
            <>
              {gt`Branch prefix`}
              <SaveMark status={prefixSave.status} />
            </>
          }
          description={gt`For example, t3 or t3/ produces t3/add-search. Leave empty for no prefix.`}
          resetAction={
            prefixMixed ||
            settings.branchNamePrefix !== DEFAULT_SERVER_SETTINGS.branchNamePrefix ? (
              <SettingResetButton
                ariaLabel={gt`Reset branch prefix to default`}
                onClick={() =>
                  updateSettings({ branchNamePrefix: DEFAULT_SERVER_SETTINGS.branchNamePrefix })
                }
              />
            ) : null
          }
          control={
            <Input
              size="sm"
              className="w-full sm:w-52"
              dir="ltr"
              key={`${scopeKey}:${prefixMixed}:${settings.branchNamePrefix}`}
              aria-label={gt`Branch prefix`}
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => {
                prefixEdited.current = true;
              }}
              placeholder={
                prefixMixed ? gt({ context: "values differ across targets" })`Mixed` : gt`No prefix`
              }
              defaultValue={prefixMixed ? "" : settings.branchNamePrefix}
              onBlur={(event) => {
                const value = event.target.value.trim();
                if (prefixEdited.current && (prefixMixed || value !== settings.branchNamePrefix))
                  prefixSave.track(
                    new Promise<boolean>((resolve) =>
                      updateSettings(
                        { branchNamePrefix: value },
                        { onSaved: () => resolve(true), onFailed: () => resolve(false) },
                      ),
                    ),
                  );
                prefixEdited.current = false;
              }}
            />
          }
        />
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
