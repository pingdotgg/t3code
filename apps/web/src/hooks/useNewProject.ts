import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  getNewProjectRepository,
  type NewProjectPublishTarget,
} from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { waitForProject } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { suggestAppAccessForRemote } from "../components/sourceControlAppAccessToast";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import { claimDraftMoveForAddedProject } from "~/composerContextRow/draftIntoAddedProject";
import { selectAddedProjectInSidebar } from "~/sidebarProjects/sidebarProjectScope";

function errorMessage(error: unknown): string {
  return plainErrorSentence(error);
}

export function useNewProject() {
  const m = useMessages();
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const publishRepository = useAtomCommand(sourceControlEnvironment.publishRepository, {
    reportFailure: false,
  });

  const publishNewRepository = async (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly target: NewProjectPublishTarget;
  }) => {
    const { label } = input.target.definition;
    const result = await publishRepository({
      environmentId: input.environmentId,
      input: {
        cwd: input.workspaceRoot,
        provider: input.target.definition.kind,
        repository: getNewProjectRepository(input.target, input.workspaceRoot),
        visibility: "private",
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg`Could not create the ${{ label }} repository`),
            description: m(
              msg`${{ error: errorMessage(squashAtomCommandFailure(result)) }} Use Publish Repository in the Git menu to try again.`,
            ),
          }),
        );
      }
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg`Published to ${{ label }}`),
        description: result.value.repository.nameWithOwner,
      }),
    );
    void suggestAppAccessForRemote(input.environmentId, result.value.remoteUrl);
  };

  return async (
    input: {
      readonly environmentId: EnvironmentId;
      readonly name: string;
      readonly publishTo: NewProjectPublishTarget | null;
    },
    openProject: (projectRef: ScopedProjectRef, project: EnvironmentProject) => Promise<void>,
  ): Promise<boolean> => {
    const result = await createNew({
      environmentId: input.environmentId,
      input: { name: input.name },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not create the project")),
            description: errorMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return false;
    }

    const { projectId, workspaceRoot, commitError } = result.value;
    // Cue: a draft armed to move into the project added here takes this one.
    claimDraftMoveForAddedProject(scopeProjectRef(input.environmentId, projectId));
    selectAddedProjectInSidebar(scopeProjectRef(input.environmentId, projectId));
    toastManager.add(
      stackedThreadToast(
        commitError === undefined
          ? {
              type: "success",
              title: m(msg`Created ${{ name: input.name }}`),
              description: workspaceRoot,
            }
          : {
              type: "warning",
              title: m(msg`Created ${{ name: input.name }} without a first commit`),
              description: m(
                msg`${{ error: commitError }} The project is in ${{ path: workspaceRoot }}.`,
              ),
            },
      ),
    );
    if (input.publishTo) {
      void publishNewRepository({
        environmentId: input.environmentId,
        workspaceRoot,
        target: input.publishTo,
      });
    }

    const projectRef = scopeProjectRef(input.environmentId, projectId);
    // Wait for the stored project path; drafts use it as their key.
    const project = await waitForProject(projectRef).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to open project")),
          description: m(
            msg`${{ error: errorMessage(error) }} It will appear in the sidebar once this client catches up.`,
          ),
        }),
      );
      return null;
    });
    if (project === null) return true;
    await openProject(projectRef, project).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to open project")),
          description: errorMessage(error),
        }),
      );
    });
    return true;
  };
}
