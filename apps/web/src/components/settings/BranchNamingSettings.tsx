import { msg, useGT, useMessages } from "gt-react";
import { BranchNamingMode, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useScopedSettingsText } from "./useScopedSettingsText";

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
  const updateSettings = useUpdateScopedSettings();
  const modeMixed = useScopedSettingsMixed(["branchNamingMode"]);
  const prefix = useScopedSettingsText("branchNamePrefix");
  const instructions = useScopedSettingsText("branchNameInstructions");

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
          onReplaced={prefix.discard}
          title={gt`Branch prefix`}
          description={gt`For example, t3 or t3/ produces t3/add-search. Leave empty for no prefix.`}
          resetAction={
            prefix.mixed ||
            settings.branchNamePrefix !== DEFAULT_SERVER_SETTINGS.branchNamePrefix ? (
              <SettingResetButton
                ariaLabel={gt`Reset branch prefix to default`}
                onClick={() => {
                  prefix.discard();
                  updateSettings({ branchNamePrefix: DEFAULT_SERVER_SETTINGS.branchNamePrefix });
                }}
              />
            ) : null
          }
          control={
            <Input
              dir="ltr"
              key={prefix.fieldKey}
              aria-label={gt`Branch prefix`}
              autoCapitalize="none"
              spellCheck={false}
              onChange={prefix.onEdit}
              placeholder={
                prefix.mixed
                  ? gt({ context: "values differ across targets" })`Mixed`
                  : gt`No prefix`
              }
              defaultValue={prefix.text}
              onBlur={(event) => prefix.onBlur(event.target.value)}
            />
          }
        />
      ) : null}
      {!modeMixed && settings.branchNamingMode === "custom" ? (
        <SettingsRow
          serverScoped
          settingKeys={["branchNameInstructions"]}
          onReplaced={instructions.discard}
          title={gt`Branch naming instructions`}
          description={gt`Appended to the naming prompt. The model returns the complete branch name; no prefix or suffix is added.`}
          resetAction={
            instructions.mixed || settings.branchNameInstructions !== "" ? (
              <SettingResetButton
                ariaLabel={gt`Reset branch naming instructions to default`}
                onClick={() => {
                  instructions.discard();
                  updateSettings({ branchNameInstructions: "" });
                }}
              />
            ) : null
          }
        >
          <div className="mt-3 max-w-2xl pb-3.5">
            <Textarea
              key={instructions.fieldKey}
              aria-label={gt`Branch naming instructions`}
              onChange={instructions.onEdit}
              rows={4}
              defaultValue={instructions.text}
              placeholder={
                instructions.mixed
                  ? gt`Mixed. Enter instructions to apply to all selected targets.`
                  : gt`Use julius/ followed by the issue ID and a short description.`
              }
              onBlur={(event) => instructions.onBlur(event.target.value)}
            />
          </div>
        </SettingsRow>
      ) : null}
    </>
  );
}
