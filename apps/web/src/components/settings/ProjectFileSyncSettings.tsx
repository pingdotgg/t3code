import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";

export function ProjectFileSyncSettings(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  value: EnvironmentId | null;
  onChange: (value: EnvironmentId | null) => void;
}) {
  const links = useLinkedEnvironments(props.environmentId);
  const query = useEnvironmentQuery(
    sourceControlEnvironment.fileSync({ environmentId: props.environmentId, input: {} }),
  );
  const status = query.data?.statuses.find((entry) => entry.projectId === props.projectId);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["fileSyncEnvironmentId"]}
      id="project-file-sync"
      title="Sync files with another machine"
      description="Copy project files both ways within seconds. Choose a linked machine with the same repository and this build. Enable sync on one machine only."
      status={
        status
          ? [
              status.message ??
                (status.state === "synced"
                  ? `Synced with ${status.environmentLabel}.`
                  : `Connecting to ${status.environmentLabel}…`),
              status.skipped ? `${status.skipped} files skipped.` : "",
              ...status.conflicts.map(
                (conflict) => `Conflict: ${conflict.path}; preserved at ${conflict.copyPath}.`,
              ),
            ]
              .filter(Boolean)
              .join(" ")
          : props.value
            ? "Waiting for sync status…"
            : "Link machines in Settings → Environments. Choose Off to stop copying; existing files stay on both machines."
      }
      control={
        <Select
          value={props.value ?? "off"}
          onValueChange={(value) => {
            if (value === "off") props.onChange(null);
            else {
              const match = [...links.keys()].find((id) => id === value);
              if (match) props.onChange(match);
            }
          }}
        >
          <SelectTrigger aria-label="Sync files with another machine">
            <SelectValue>
              {props.value ? (links.get(props.value) ?? props.value) : "Off"}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="off">Off</SelectItem>
            {[...links].map(([id, label]) => (
              <SelectItem key={id} value={id}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
