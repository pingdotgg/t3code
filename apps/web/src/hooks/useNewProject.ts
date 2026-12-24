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
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { type M, msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { waitForProject } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { suggestAppAccessForRemote } from "../components/sourceControlAppAccessToast";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useNavigate } from "@tanstack/react-router";
import { setActiveCompanyKey } from "~/companyWorkspace";
import { getClientSettings } from "./useSettings";
import { useWriteCompanyBrain } from "../components/companyHub/useWriteCompanyBrain";

function errorMessage(error: unknown, m: M): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : m(msg("An error occurred."));
}

export function useNewProject() {
  const m = useMessages();
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const publishRepository = useAtomCommand(sourceControlEnvironment.publishRepository, {
    reportFailure: false,
  });
  const writeCompanyBrain = useWriteCompanyBrain();
  const navigate = useNavigate();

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
              msg`${{ error: errorMessage(squashAtomCommandFailure(result), m) }} Use Publish Repository in the Git menu to try again.`,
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
      readonly kind?: "project" | "company";
      readonly companyProjectId?: ProjectId | null;
      readonly publishTo: NewProjectPublishTarget | null;
    },
    openProject: (projectRef: ScopedProjectRef, project: EnvironmentProject) => Promise<void>,
  ): Promise<boolean> => {
    const result = await createNew({
      environmentId: input.environmentId,
      input: {
        name: input.name,
        ...(input.kind === "company" ? { isCompany: true } : {}),
        ...(input.kind !== "company" && input.companyProjectId
          ? { companyProjectId: input.companyProjectId }
          : {}),
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not create the project")),
            description: errorMessage(squashAtomCommandFailure(result), m),
          }),
        );
      }
      return false;
    }

    const { projectId, workspaceRoot, commitError } = result.value;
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
    if (input.publishTo && input.kind !== "company") {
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
            msg`${{ error: errorMessage(error, m) }} It will appear in the sidebar once this client catches up.`,
          ),
        }),
      );
      return null;
    });
    if (project === null) return true;
    if (input.kind === "company") {
      await writeCompanyBrain({ environmentId: input.environmentId, workspaceRoot });
      const projectKey = deriveLogicalProjectKeyFromSettings(
        project,
        selectProjectGroupingSettings(getClientSettings()),
      );
      setActiveCompanyKey(projectKey);
      await navigate({
        to: "/settings/company",
        search: { project: projectKey, machine: undefined, checkout: undefined },
      });
      return true;
    }
    await openProject(projectRef, project).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to open project")),
          description: errorMessage(error, m),
        }),
      );
    });
    return true;
  };
}
