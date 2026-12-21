import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { Button } from "../ui/button";
import { WorktreeBaseBranchPicker } from "../WorktreeBaseBranchPicker";
import { AdvancedSettings } from "./AdvancedSettings";
import { BranchNamingSettings } from "./BranchNamingSettings";
import { WorktreeSubmodulesRow } from "./ProjectDefaultsSettings";
import { scopedSettingsTargetMember } from "./scopedSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { ProjectScopeMenu } from "./SettingsScopeSentence";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { WorktreeCleanupSection, WorktreesDirectoryRow } from "./StorageSettings";
import {
  useClearScopedSettings,
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

function DefaultBaseBranchRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const setting = searchableSetting("default-worktree-base-branch");
  const { scope, target } = useSettingsScope();
  const mixed = useScopedSettingsMixed(["defaultWorktreeBaseBranch"]);
  const updateSettings = useUpdateScopedSettings();
  const clearSettings = useClearScopedSettings();
  if (scope.kind !== "project" && scope.kind !== "checkout") {
    return (
      <SettingsRow
        {...setting}
        description={gt`Choose a project to set its starting branch for new worktrees.`}
        control={<ProjectScopeMenu requireProject />}
      />
    );
  }
  const member = target && scopedSettingsTargetMember(scope, target);
  const branch = target?.settings.defaultWorktreeBaseBranch;
  return (
    <SettingsRow
      {...setting}
      serverScoped
      settingKeys={["defaultWorktreeBaseBranch"]}
      description={
        member && !mixed && !branch
          ? gt`Use the repository’s default branch, or the current branch if no default is available.`
          : gt`New worktrees start from this branch. You can choose a different one for each thread.`
      }
      control={
        member ? (
          <div className="w-full @min-[32rem]/settings-row:w-52">
            <WorktreeBaseBranchPicker
              key={member.physicalProjectKey}
              environmentId={member.environmentId}
              cwd={member.workspaceRoot}
              value={mixed ? "" : (branch ?? "")}
              onValueChange={(name) => updateSettings({ defaultWorktreeBaseBranch: name })}
              projectDefault={{
                ariaLabel: setting.title,
                mixed,
                onAutomatic: () => clearSettings(["defaultWorktreeBaseBranch"]),
              }}
            />
          </div>
        ) : (
          <Button variant="outline" size="sm" disabled>
            {gt`Unavailable`}
          </Button>
        )
      }
    />
  );
}

function StartFromRemoteRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["newWorktreesStartFromOrigin"]}
      {...searchableSetting("start-from-origin")}
      description={gt`Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.`}
      resetAction={
        settings.newWorktreesStartFromOrigin !==
        DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin ? (
          <SettingResetButton
            ariaLabel={gt`Reset new worktrees start from remote to default`}
            onClick={() =>
              updateSettings({
                newWorktreesStartFromOrigin: DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["newWorktreesStartFromOrigin"]}
          checked={settings.newWorktreesStartFromOrigin}
          onCheckedChange={(checked) =>
            updateSettings({ newWorktreesStartFromOrigin: Boolean(checked) })
          }
          aria-label={gt`Start new worktrees from remote by default`}
        />
      }
    />
  );
}

export function WorktreesSettingsPanel() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { scope } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="worktree-creation"
        title={gt({ context: "settings section about creating worktrees" })`Creation`}
      >
        {!isProjectScope && <WorktreesDirectoryRow />}
        <DefaultBaseBranchRow />
        <StartFromRemoteRow />
        <AdvancedSettings targetIds={[searchableSetting("worktree-submodules").id]}>
          <WorktreeSubmodulesRow />
        </AdvancedSettings>
      </SettingsSection>
      <SettingsSection id="worktree-branches" title={gt`Branches`}>
        <BranchNamingSettings />
      </SettingsSection>
      <WorktreeCleanupSection />
    </SettingsPageContainer>
  );
}
