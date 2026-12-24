import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import { resolveEffectiveDefaultProfile } from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT } from "gt-react-native";

import { CONTROL_PLANE_SANDBOX_HOST } from "../../state/sandbox-host";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";
import type { SettingsTarget } from "../settings/settings-environment-filter";
import {
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "../settings/settings-scoped-server";
import { useSettingsWriter } from "../settings/useSettingsWriter";
import { MenuSelectRow } from "./SandboxFormRows";
import { useSandboxPreferences } from "./useSandboxHost";
import { useSandboxStatus } from "./useSandboxStatus";

const INHERIT_PROFILE_VALUE = "__inherit__";

/** Per-project default sandbox profile override. */
export function ProjectSandboxProfileSection(props: {
  readonly member: EnvironmentProject;
  readonly environment: SettingsTarget;
  readonly title: string;
}) {
  const gt = useGT();
  const { member, environment } = props;
  const environmentId = environment.environmentId;
  const targets = resolveMobileSettingsTargets([environment], [member]);
  const settings = targets[0]?.settings;
  const write = useSettingsWriter();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const { controlPlaneUrl, defaultProfileOverride } = useSandboxPreferences();
  const direct = normalizeSandboxControlPlaneUrl(controlPlaneUrl) !== null;
  const status = useSandboxStatus(
    direct ? CONTROL_PLANE_SANDBOX_HOST : environmentId,
    !direct && member.workspaceRoot ? { projectCwd: member.workspaceRoot } : {},
  );

  const savedProfile = settings?.sandboxProfile?.trim() || null;
  const profiles = status.data?.profiles ?? [];
  const inheritedDefaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    status.data?.defaultProfile ?? null,
    defaultProfileOverride,
  );

  const save = (patch: ServerSettingsPatch) =>
    write(targets, planMobileScopedSettingsPatch(targets, true, patch));

  if (!settings || (!status.data?.available && savedProfile === null)) return null;

  return (
    <SettingsSection
      title={props.title}
      footer={gt`Sandbox profile used by default when creating sandboxes for this project.`}
    >
      <MenuSelectRow
        label={gt`Default profile`}
        value={
          savedProfile ??
          (inheritedDefaultProfile
            ? gt`Inherit (${{ profile: inheritedDefaultProfile }})`
            : gt`Inherit default`)
        }
        disabled={!canWrite}
        actions={[
          {
            id: INHERIT_PROFILE_VALUE,
            title: inheritedDefaultProfile
              ? gt`Inherit default (${{ profile: inheritedDefaultProfile }})`
              : gt`Inherit default`,
            state: savedProfile === null ? ("on" as const) : ("off" as const),
          },
          ...(savedProfile && !profiles.some((candidate) => candidate.name === savedProfile)
            ? [
                {
                  id: savedProfile,
                  title: savedProfile,
                  state: "on" as const,
                },
              ]
            : []),
          ...profiles.map((candidate) => ({
            id: candidate.name,
            title: candidate.name,
            ...(candidate.provider ? { subtitle: candidate.provider } : {}),
            state: candidate.name === savedProfile ? ("on" as const) : ("off" as const),
          })),
        ]}
        onSelect={(next) =>
          void save({ sandboxProfile: next === INHERIT_PROFILE_VALUE ? null : next })
        }
      />
    </SettingsSection>
  );
}
