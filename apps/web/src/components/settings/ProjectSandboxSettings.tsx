import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { SandboxStatusInput, SandboxStatusResult } from "@t3tools/contracts/sandbox";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { BoxIcon } from "lucide-react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useClientSettings } from "../../hooks/useSettings";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { sandboxEnvironment, useSandboxDefaultProfileOverride } from "../../state/sandbox";
import { resolveEffectiveDefaultProfile } from "../BranchToolbarSandboxSelector.logic";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const INHERIT_PROFILE_VALUE = "__inherit__";
const EMPTY_SANDBOX_STATUS_INPUT: SandboxStatusInput = {};
const NO_SANDBOX_STATUS_ATOM = Atom.make<AsyncResult.AsyncResult<SandboxStatusResult, unknown>>(
  AsyncResult.initial(true),
).pipe(Atom.withLabel("project-sandbox-settings:no-host"));

/** Per-project default sandbox profile override. */
export function ProjectSandboxSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateScopedSettings = useUpdateScopedSettings();
  const profileMixed = useScopedSettingsMixed(["sandboxProfile"]);
  const hasControlPlane = useClientSettings(
    (clientSettings) => clientSettings.sandboxControlPlaneUrl.trim().length > 0,
  );

  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hostEnvironmentId =
    localEnvironmentId ?? primaryEnvironmentId ?? connectedEnvironments[0]?.environmentId ?? null;
  const hostProjectCwd =
    !hasControlPlane &&
    hostEnvironmentId !== null &&
    (scope.kind === "project" || scope.kind === "checkout")
      ? (scope.members.find((member) => member.environmentId === hostEnvironmentId)
          ?.workspaceRoot ?? null)
      : null;
  const statusResult = useAtomValue(
    hostEnvironmentId
      ? sandboxEnvironment.status({
          environmentId: hostEnvironmentId,
          input: hostProjectCwd ? { projectCwd: hostProjectCwd } : EMPTY_SANDBOX_STATUS_INPUT,
        })
      : NO_SANDBOX_STATUS_ATOM,
  );
  const statusData: SandboxStatusResult | null = selectEnvironmentQueryData(statusResult);
  const defaultProfileOverride = useSandboxDefaultProfileOverride();
  const profiles = statusData?.profiles ?? [];
  const projectProfileOverride = settings.sandboxProfile?.trim() || null;
  const inheritedDefaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    statusData?.defaultProfile ?? null,
    defaultProfileOverride,
  );
  const canEdit = connectedEnvironments.length > 0;

  if (!statusData?.available && projectProfileOverride === null) {
    return null;
  }

  return (
    <SettingsSection id="project-sandbox" title={gt`Sandbox`} icon={<BoxIcon className="size-4" />}>
      <SettingsRow
        serverScoped
        settingKeys={["sandboxProfile"]}
        mixed={profileMixed}
        {...setting("project-sandbox")}
        title={gt`Default profile`}
        description={gt`Sandbox profile used by default when creating sandboxes for this project. Leave on inherit to follow your global or host default.`}
        onResetOverride={() => updateScopedSettings({ sandboxProfile: null })}
        control={
          <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
            <Select
              value={projectProfileOverride ?? INHERIT_PROFILE_VALUE}
              disabled={!canEdit}
              onValueChange={(nextValue) => {
                if (typeof nextValue !== "string") return;
                const next = nextValue === INHERIT_PROFILE_VALUE ? null : nextValue;
                if (next === settings.sandboxProfile) return;
                updateScopedSettings({ sandboxProfile: next });
              }}
            >
              <SelectTrigger
                size="xs"
                className="w-full sm:w-56"
                aria-label={gt`Default sandbox profile`}
              >
                <SelectValue>
                  {projectProfileOverride
                    ? projectProfileOverride
                    : inheritedDefaultProfile
                      ? gt`Inherit (${{ profile: inheritedDefaultProfile }})`
                      : gt`Inherit default`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup matchTriggerWidth>
                <SelectItem value={INHERIT_PROFILE_VALUE}>
                  {inheritedDefaultProfile
                    ? gt`Inherit default (${{ profile: inheritedDefaultProfile }})`
                    : gt`Inherit default`}
                </SelectItem>
                {projectProfileOverride &&
                !profiles.some((profile) => profile.name === projectProfileOverride) ? (
                  <SelectItem value={projectProfileOverride}>{projectProfileOverride}</SelectItem>
                ) : null}
                {profiles.map((profile) => (
                  <SelectItem key={profile.name} value={profile.name}>
                    {profile.provider ? `${profile.name} (${profile.provider})` : profile.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {settings.sandboxProfile !== null ? (
              <SettingResetButton
                ariaLabel={gt`Clear project default sandbox profile`}
                tooltip={gt`Clear project default sandbox profile`}
                onClick={() => updateScopedSettings({ sandboxProfile: null })}
              />
            ) : null}
          </div>
        }
      />
    </SettingsSection>
  );
}
