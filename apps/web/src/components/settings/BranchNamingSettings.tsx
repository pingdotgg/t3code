import { msg, useGT, useMessages } from "gt-react";
import { useRef } from "react";
import { BranchNamingMode, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useFailedSettingText } from "./useFailedSettingText";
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
  const instructionsEdited = useRef(false);
  const updateSettings = useUpdateScopedSettings();
  const modeMixed = useScopedSettingsMixed(["branchNamingMode"]);
  const prefixMixed = useScopedSettingsMixed(["branchNamePrefix"]);
  const instructionsMixed = useScopedSettingsMixed(["branchNameInstructions"]);
  const failedPrefix = useFailedSettingText(
    "branchNamePrefix",
    prefixMixed ? null : settings.branchNamePrefix,
  );
  const failedInstructions = useFailedSettingText(
    "branchNameInstructions",
    instructionsMixed ? null : settings.branchNameInstructions,
  );

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["branchNamingMode"]}
        {...searchableSetting("worktree-branch-naming")}
        description={gt`Choose how new worktree branches are named from your first message.`}
        status={
          !modeMixed && settings.branchNamingMode === "semantic"
            ? gt`The model chooses a prefix that describes the work, such as feat/add-search, fix/login-timeout, or refactor/auth.`
            : undefined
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
          title={gt`Branch prefix`}
          description={gt`For example, t3 or t3/ produces t3/add-search. Leave empty for no prefix.`}
          resetAction={
            prefixMixed ||
            settings.branchNamePrefix !== DEFAULT_SERVER_SETTINGS.branchNamePrefix ? (
              <SettingResetButton
                ariaLabel={gt`Reset branch prefix to default`}
                onClick={() => {
                  failedPrefix.forget();
                  updateSettings({ branchNamePrefix: DEFAULT_SERVER_SETTINGS.branchNamePrefix });
                }}
              />
            ) : null
          }
          control={
            <Input
              dir="ltr"
              key={`${scopeKey}:${prefixMixed}:${settings.branchNamePrefix}:${failedPrefix.text}`}
              aria-label={gt`Branch prefix`}
              autoCapitalize="none"
              spellCheck={false}
              onChange={() => {
                prefixEdited.current = true;
              }}
              placeholder={
                prefixMixed ? gt({ context: "values differ across targets" })`Mixed` : gt`No prefix`
              }
              defaultValue={failedPrefix.text ?? (prefixMixed ? "" : settings.branchNamePrefix)}
              onBlur={(event) => {
                if (!prefixEdited.current) return;
                prefixEdited.current = false;
                failedPrefix.forget();
                const value = event.target.value.trim();
                if (prefixMixed || value !== settings.branchNamePrefix)
                  updateSettings(
                    { branchNamePrefix: value },
                    { onFailed: () => failedPrefix.keep(value) },
                  );
              }}
            />
          }
        />
      ) : null}
      {!modeMixed && settings.branchNamingMode === "custom" ? (
        <SettingsRow
          serverScoped
          settingKeys={["branchNameInstructions"]}
          title={gt`Branch naming instructions`}
          description={gt`Appended to the naming prompt. The model returns the complete branch name; no prefix or suffix is added.`}
          resetAction={
            instructionsMixed || settings.branchNameInstructions !== "" ? (
              <SettingResetButton
                ariaLabel={gt`Reset branch naming instructions to default`}
                onClick={() => {
                  failedInstructions.forget();
                  updateSettings({ branchNameInstructions: "" });
                }}
              />
            ) : null
          }
        >
          <div className="mt-3 max-w-2xl pb-3.5">
            <Textarea
              key={`${scopeKey}:${instructionsMixed}:${settings.branchNameInstructions}:${failedInstructions.text}`}
              aria-label={gt`Branch naming instructions`}
              onChange={() => {
                instructionsEdited.current = true;
              }}
              rows={4}
              defaultValue={
                failedInstructions.text ??
                (instructionsMixed ? "" : settings.branchNameInstructions)
              }
              placeholder={
                instructionsMixed
                  ? gt`Mixed. Enter instructions to apply to all selected targets.`
                  : gt`Use julius/ followed by the issue ID and a short description.`
              }
              onBlur={(event) => {
                if (!instructionsEdited.current) return;
                instructionsEdited.current = false;
                failedInstructions.forget();
                const value = event.target.value.trim();
                if (instructionsMixed || value !== settings.branchNameInstructions)
                  updateSettings(
                    { branchNameInstructions: value },
                    { onFailed: () => failedInstructions.keep(value) },
                  );
              }}
            />
          </div>
        </SettingsRow>
      ) : null}
    </>
  );
}
