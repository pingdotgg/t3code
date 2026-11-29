import { useAtomValue } from "@effect/atom-react";
import {
  isTeamAdminRole,
  sanitizeWorkspaceImage,
  WORKSPACE_IMAGE_MAX_BYTES,
  type EnvironmentId,
  type TeamMember,
  type TeamWorkspace,
  type WorkspaceIcon,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { teamEnvironment } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { ProjectIconPickerDialog } from "../settings/ProjectIconPickerDialog";
import { SettingsRow } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Input } from "../ui/input";
import { WorkspaceAvatar } from "./WorkspaceAvatar";

function WorkspaceImageUpload({
  name,
  current,
  close,
  save,
}: {
  readonly name: string;
  readonly current: string | null;
  readonly close: () => void;
  readonly save: (icon: WorkspaceIcon) => void;
}) {
  const gt = useGT();
  const [image, setImage] = useState(current);
  const [error, setError] = useState(false);
  const reader = useRef<FileReader | null>(null);
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <WorkspaceAvatar name={name} icon={image ? { kind: "image", dataUrl: image } : null} />
        <Input
          type="file"
          accept=".png,.jpg,.jpeg,.webp,.svg"
          aria-label={gt("Upload a workspace image", { $id: "team.workspace.image.upload" })}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (!file) return;
            reader.current?.abort();
            setImage(null);
            setError(file.size > WORKSPACE_IMAGE_MAX_BYTES);
            if (file.size > WORKSPACE_IMAGE_MAX_BYTES) return;
            const nextReader = new FileReader();
            reader.current = nextReader;
            nextReader.onerror = () => setError(true);
            nextReader.onload = () => {
              const sanitized =
                typeof nextReader.result === "string"
                  ? sanitizeWorkspaceImage(nextReader.result)
                  : null;
              setImage(sanitized);
              setError(sanitized === null);
            };
            nextReader.readAsDataURL(file);
          }}
        />
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {gt("Use a PNG, JPEG, WebP, or static SVG image up to 256 KB.", {
            $id: "team.workspace.image.invalid",
          })}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={close}>
          {gt("Cancel")}
        </Button>
        <Button
          disabled={!image}
          onClick={() => {
            if (!image) return;
            save({ kind: "image", dataUrl: image });
            close();
          }}
        >
          {gt("Save icon")}
        </Button>
      </div>
    </div>
  );
}

function WorkspaceIconRow({
  id,
  label,
  name,
  icon,
  save,
}: {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly icon: WorkspaceIcon | null;
  readonly save?: (icon: WorkspaceIcon | null) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <SettingsRow
      id={id}
      title={label}
      control={
        <div className="flex items-center gap-2">
          <WorkspaceAvatar name={name} icon={icon} />
          {save ? (
            <>
              <Tooltip>
                <TooltipTrigger
                  render={<Button variant="outline" size="sm" onClick={() => setOpen(true)} />}
                >
                  {gt("Change icon", { $id: "team.workspace.icon.change" })}
                </TooltipTrigger>
                <TooltipPopup>{label}</TooltipPopup>
              </Tooltip>
              {icon ? (
                <Button variant="ghost" size="sm" onClick={() => save(null)}>
                  {gt("Reset to default")}
                </Button>
              ) : null}
              <ProjectIconPickerDialog
                current={icon?.kind === "image" ? null : icon}
                projectName={name}
                open={open}
                onOpenChange={setOpen}
                onSelect={save}
                additionalTab={{
                  label: gt("Image"),
                  title: label,
                  description: gt("Choose an icon, emoji, monogram, or image.", {
                    $id: "team.workspace.icon.options",
                  }),
                  selected: icon?.kind === "image",
                  render: (close) => (
                    <WorkspaceImageUpload
                      name={name}
                      current={icon?.kind === "image" ? icon.dataUrl : null}
                      close={close}
                      save={save}
                    />
                  ),
                }}
              />
            </>
          ) : null}
        </div>
      }
    />
  );
}

export function TeamWorkspaceIconSettings({
  team,
  member,
  environmentId,
}: {
  readonly team: TeamWorkspace;
  readonly member: TeamMember | null;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const mayUpdate = useAtomValue(teamEnvironment.updateIcon.permissionAtom(environmentId));
  const update = useAtomCommand(teamEnvironment.updateIcon);
  const editable = mayUpdate && member?.status === "active" && isTeamAdminRole(member.role);
  return (
    <WorkspaceIconRow
      id="teams-workspace-icon"
      label={gt("Team workspace icon", { $id: "team.workspace.icon.team" })}
      name={team.name}
      icon={team.icon ?? null}
      {...(editable
        ? { save: (icon: WorkspaceIcon | null) => void update({ environmentId, input: { icon } }) }
        : {})}
    />
  );
}

export function PersonalWorkspaceIconSettings() {
  const gt = useGT();
  const icon = useClientSettings((settings) => settings.personalWorkspaceIcon);
  return (
    <WorkspaceIconRow
      id="teams-personal-workspace-icon"
      label={gt("Personal workspace icon", { $id: "team.workspace.icon.personal" })}
      name="me"
      icon={icon ?? null}
      save={(personalWorkspaceIcon) => void updateClientSettings({ personalWorkspaceIcon })}
    />
  );
}
