import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { SettingsSection } from "./components/SettingsSection";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";

export function ProjectFileSyncSettings(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  value: EnvironmentId | null;
  disabled: boolean;
  onChange: (value: EnvironmentId | null) => void;
}) {
  const links = useLinkedEnvironments(props.environmentId);
  const query = useEnvironmentQuery(
    sourceControlEnvironment.fileSync({ environmentId: props.environmentId, input: {} }),
  );
  const status = query.data?.statuses.find((entry) => entry.projectId === props.projectId);
  const feedback = status
    ? [
        status.message ?? status.state,
        status.skipped ? `${status.skipped} files skipped.` : "",
        ...status.conflicts.map(
          (entry) => `Conflict: ${entry.path}; preserved at ${entry.copyPath}.`,
        ),
      ]
        .filter(Boolean)
        .join(" ")
    : "";
  return (
    <SettingsSection
      title="Sync project files"
      footer={`Copy files both ways within seconds. Register the same repository on both machines. Both need this build and a full-access link in Settings → Environments. Enable here only. Git history, ignored files, and worktrees stay separate. Files over 16 MiB are skipped. Conflicts keep .t3-conflict copies. ${feedback}`}
    >
      <ListChoiceRow
        label="Off"
        description="Stop copying; keep existing files on both machines."
        selected={props.value === null}
        disabled={props.disabled}
        onPress={() => props.onChange(null)}
      />
      {[...links].map(([id, label]) => (
        <ListChoiceRow
          key={id}
          label={label}
          selected={props.value === id}
          disabled={props.disabled}
          separated
          onPress={() => props.onChange(id)}
        />
      ))}
    </SettingsSection>
  );
}
