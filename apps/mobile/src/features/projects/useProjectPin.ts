import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { HomeProjectScope } from "../home/homeThreadList";

/** Pins or unpins every machine's copy of a project, as Settings > Projects does. */
export function useProjectPin() {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const organizeProject = useAtomCommand(projectEnvironment.update, {
    label: "project pin update",
    reportFailure: false,
  });
  // Older servers drop pins, and an offline member could not take one.
  const canPin = (scope: HomeProjectScope) =>
    scope.projects.every((project) => {
      const environment = environments.find(
        (candidate) => candidate.environmentId === project.environmentId,
      );
      return (
        environment?.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.projectOrganization === true
      );
    });
  const togglePin = async (scope: HomeProjectScope) => {
    const pinned = !scope.pinned;
    for (const project of scope.projects) {
      if (!readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope)) {
        Dialog.alert(
          gt("Failed to update project"),
          gt("This connection can no longer change it."),
        );
        return;
      }
      const result = await organizeProject({
        environmentId: project.environmentId,
        input: { projectId: project.id, pinned },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          Dialog.alert(
            gt('Failed to update "{project}"', { project: project.title }),
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : gt("An error occurred."),
          );
        }
        return;
      }
    }
  };
  return { canPin, togglePin };
}
