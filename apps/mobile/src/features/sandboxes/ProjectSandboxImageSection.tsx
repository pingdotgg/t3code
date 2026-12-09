import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import {
  parseSandboxImageCommandsText,
  resolveEffectiveDefaultProfile,
  resolveEffectiveProfile,
  validateSandboxImageCommands,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type SandboxBuildBaseImageMode,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { buildSandboxBaseImage } from "../../state/sandbox";
import { CONTROL_PLANE_SANDBOX_HOST } from "../../state/sandbox-host";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import type { SettingsTarget } from "../settings/settings-environment-filter";
import {
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "../settings/settings-scoped-server";
import { useSettingsWriter } from "../settings/useSettingsWriter";
import { MenuSelectRow, TextFieldRow } from "./SandboxFormRows";
import { SandboxOperationCard } from "./SandboxOperationCard";
import { useSandboxActions } from "./useSandboxActions";
import { useSandboxPreferences } from "./useSandboxHost";
import { useSandboxStatus } from "./useSandboxStatus";

/**
 * The image new sandboxes for one project checkout start from, and building one on the
 * checkout's machine. Saved with the project's settings on that machine.
 */
export function ProjectSandboxImageSection(props: {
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
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const actions = useSandboxActions(environmentId);
  // With a control plane set, this device asks it for sandboxes itself. It builds no images:
  // that is sbxctl on a computer, which this section then cannot reach.
  const { controlPlaneUrl, defaultProfileOverride } = useSandboxPreferences();
  const direct = normalizeSandboxControlPlaneUrl(controlPlaneUrl) !== null;
  const status = useSandboxStatus(
    direct ? CONTROL_PLANE_SANDBOX_HOST : environmentId,
    direct ? {} : { projectCwd: member.workspaceRoot },
  );

  const savedImage = settings?.sandboxBaseImage ?? "";
  const savedCommands = (settings?.sandboxImageCommands ?? []).join("\n");
  const prebuilt = Boolean(savedImage && settings?.sandboxBaseImagePrebuilt);
  const [imageDraft, setImageDraft] = useState<string | null>(null);
  const [commandsDraft, setCommandsDraft] = useState<string | null>(null);
  const [setupCommand, setSetupCommand] = useState("");
  const [profileChoice, setProfileChoice] = useState<string | undefined>(undefined);
  // Several checkouts each draw this section; only the one that started a build shows it.
  const [startedBuild, setStartedBuild] = useState(false);
  const image = imageDraft ?? savedImage;
  const commands = commandsDraft ?? savedCommands;
  const commandLines = parseSandboxImageCommandsText(commands);
  const invalidCommand = validateSandboxImageCommands(commandLines);
  const profiles = status.data?.profiles ?? [];
  const effectiveDefaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    status.data?.defaultProfile ?? null,
    defaultProfileOverride,
  );
  const profile = resolveEffectiveProfile(profiles, effectiveDefaultProfile, profileChoice);

  const save = (patch: ServerSettingsPatch) =>
    write(targets, planMobileScopedSettingsPatch(targets, true, patch));

  const commitImage = async () => {
    const next = image.trim();
    setImageDraft(null);
    if (next === savedImage) return;
    await save(
      next.length > 0
        ? { sandboxBaseImage: next }
        : { sandboxBaseImage: null, sandboxBaseImagePrebuilt: false },
    );
  };
  const commitCommands = async () => {
    setCommandsDraft(null);
    if (invalidCommand !== null || commandLines.join("\n") === savedCommands) return;
    await save({ sandboxImageCommands: commandLines });
  };

  const build = async (mode: SandboxBuildBaseImageMode) => {
    const baseImage = savedImage.trim();
    const setupCmd = setupCommand.trim();
    setStartedBuild(true);
    const imageId = await buildSandboxBaseImage({
      hostEnvironmentId: environmentId,
      rpcInput: {
        mode,
        projectCwd: member.workspaceRoot,
        ...(profile ? { profile } : {}),
        ...(baseImage && !prebuilt ? { baseImage } : {}),
        ...(commandLines.length > 0 ? { imageCommands: commandLines } : {}),
        ...(mode === "bake" && setupCmd ? { setupCmd } : {}),
      },
    });
    if (imageId !== null) {
      await save({ sandboxBaseImage: imageId, sandboxBaseImagePrebuilt: true });
    }
  };
  const buildDisabled =
    direct ||
    !canWrite ||
    !canOperate ||
    actions.busy ||
    invalidCommand !== null ||
    profile === null;

  // Shown only where sandboxes can be made: most machines have neither sbxctl nor a control plane.
  if (!settings || !status.data?.available) return null;
  return (
    <>
      {startedBuild ? <SandboxOperationCard /> : null}
      <SettingsSection
        title={props.title}
        footer={
          direct
            ? gt`New sandboxes for this project start from this image. Building one needs sbxctl on a computer: with a control plane set, this device talks to it directly and cannot build images.`
            : gt`New sandboxes for this project start from this image. Build one here to bake in tools, or the repository and its dependencies, so sandboxes start faster.`
        }
      >
        <TextFieldRow
          label={gt`Base image or built image ID`}
          value={image}
          onChange={setImageDraft}
          onEndEditing={() => void commitImage()}
          placeholder={gt`Default`}
          disabled={!canWrite}
        />
        <SettingsSwitchRow
          label={gt`Already built`}
          subtitle={gt`Use the image as it is, without running the build commands.`}
          value={prebuilt}
          disabled={!canWrite || savedImage.length === 0}
          onValueChange={(value) => void save({ sandboxBaseImagePrebuilt: value })}
        />
        <TextFieldRow
          borderTop
          multiline
          label={gt`Build commands`}
          value={commands}
          onChange={setCommandsDraft}
          onEndEditing={() => void commitCommands()}
          // oxlint-disable-next-line t3code/no-untranslated-copy -- a Dockerfile command, not prose
          placeholder="RUN apt-get install -y ripgrep"
          disabled={!canWrite || prebuilt}
          error={
            invalidCommand
              ? gt`Line ${{ line: invalidCommand.lineIndex + 1 }} must start with RUN, ENV, WORKDIR, ARG, SHELL or USER.`
              : null
          }
        />
        <MenuSelectRow
          borderTop
          label={gt`Build with profile`}
          value={profile ?? (status.data ? gt`None configured` : gt`Loading…`)}
          actions={profiles.map((candidate) => ({
            id: candidate.name,
            title: candidate.name,
            subtitle: candidate.provider,
            state: candidate.name === profile ? ("on" as const) : ("off" as const),
          }))}
          onSelect={setProfileChoice}
        />
        <TextFieldRow
          borderTop
          label={gt`Setup command when baking`}
          value={setupCommand}
          onChange={setSetupCommand}
          placeholder={gt`Optional, such as pnpm install`}
        />
        <View className="flex-row flex-wrap gap-3 border-t border-border-subtle p-4">
          <Button
            label={gt`Build image`}
            size="compact"
            disabled={buildDisabled}
            onPress={() => void build("build")}
          />
          <Button
            label={gt`Bake with repository`}
            size="compact"
            disabled={buildDisabled}
            onPress={() => void build("bake")}
          />
        </View>
      </SettingsSection>
    </>
  );
}
