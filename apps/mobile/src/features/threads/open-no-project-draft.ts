import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { workspaceConnections } from "../../state/workspace";
import { noProjectNewTaskTarget } from "./new-task-project-selection";

let creatingFolder = false;

/**
 * Opens a new No project draft on the list's machine, making that machine's No project folder
 * first when it has none. `focusComposer` raises the keyboard once the draft shows.
 */
export async function openNoProjectDraft(input: {
  readonly environmentId: EnvironmentId | null;
  readonly focusComposer: boolean;
  readonly selectThreadRoute: (params: ReactNavigation.RootParamList["Thread"]) => void;
}): Promise<void> {
  if (creatingFolder) return;
  const m = await getMessages();
  const open = (project: EnvironmentProject) =>
    input.selectThreadRoute({
      draft: {
        requestId: uuidv4(),
        environmentId: String(project.environmentId),
        projectId: String(project.id),
        ...(input.focusComposer ? { focusComposer: "1" } : {}),
      },
    });
  const target = noProjectNewTaskTarget({
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    environments: appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .filter((environment) => environment.isEnabled),
    serverConfigs: appAtomRegistry.get(environmentServerConfigsAtom),
    selectedEnvironmentId: input.environmentId,
  });
  if (target === null) {
    Dialog.alert(
      m(msg("Could not start without a project")),
      m(msg("No connected environment offers threads without a project.")),
    );
    return;
  }
  if (target.kind === "project") {
    open(target.project);
    return;
  }
  creatingFolder = true;
  // If the user goes elsewhere while the folder is made, the draft stays closed.
  const startRoute = rootNavigationRef.getCurrentRoute();
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId: target.environmentId, input: {} },
    { reportFailure: false },
  ).finally(() => {
    creatingFolder = false;
  });
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not start without a project")),
        errorDisplayMessage(error, m) ??
          m(msg("The folder for threads without a project could not be created.")),
      );
    }
    return;
  }
  const route = rootNavigationRef.getCurrentRoute();
  if (route?.key !== startRoute?.key || route?.params !== startRoute?.params) return;
  open(result.value);
}
