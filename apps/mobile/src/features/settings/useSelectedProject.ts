import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { deriveProjectGroupLabel } from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

/** The project the Settings filter picks, with its checkouts on the picked environments. */
export function useSelectedProject() {
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const group = projectGroups.find((entry) => entry.key === selectedProjectKey);
  const ids = new Set(selectedTargets.map((entry) => entry.environmentId));
  const members =
    group?.members
      .map((entry) => entry.project)
      .filter((project) => ids.has(project.environmentId)) ?? [];
  const editable = useEnvironmentsWithScope(members, AuthOrchestrationOperateScope);
  const representative = members[0];
  if (group === undefined || representative === undefined) return null;
  return {
    group,
    members,
    representative,
    targets: selectedTargets,
    displayName: deriveProjectGroupLabel({ groupKey: group.key, representative, members }),
    canEdit: members.every((member) => editable.has(member.environmentId)),
  };
}

type ProjectUpdate = Partial<{
  title: string;
  faviconPath: string | null;
  projectIcon: ProjectIconOverride | null;
  pinned: boolean;
  archived: boolean;
}>;

/** Writes one update to each checkout, one machine at a time, stopping at the first failure. */
export function useProjectMembersUpdate() {
  const gt = useGT();
  const m = useMessages();
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  return async (
    members: ReadonlyArray<EnvironmentProject>,
    input: ProjectUpdate | ((member: EnvironmentProject) => ProjectUpdate),
  ): Promise<boolean> => {
    for (const member of members) {
      if (!readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope)) {
        Dialog.alert(gt`Failed to update project`, gt`This connection can no longer change it.`);
        return false;
      }
      const result = await updateProject({
        environmentId: member.environmentId,
        input: {
          projectId: member.id,
          ...(typeof input === "function" ? input(member) : input),
        },
      });
      if (result._tag === "Success") continue;
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt`Failed to update "${{ project: member.title }}"`,
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
        );
      }
      return false;
    }
    return true;
  };
}
