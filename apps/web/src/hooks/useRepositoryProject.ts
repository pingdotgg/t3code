import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { getCloneDestinationPath } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  SourceControlProviderKind,
  SourceControlRepositoryError,
  type EnvironmentId,
  type ScopedProjectRef,
  type SourceControlRepositoryVisibility,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { newProjectId } from "../lib/utils";
import { readProjects } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

const GITHUB = SourceControlProviderKind.make("github");
const isRepositoryError = Schema.is(SourceControlRepositoryError);

export type RepositoryProjectResult =
  | { readonly kind: "added"; readonly projectRef: ScopedProjectRef }
  /** The name is in use on GitHub. */
  | { readonly kind: "taken" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "interrupted" };

function failure<A, E>(
  result: AsyncResult.Failure<A, E>,
  m: MessageResolver,
): RepositoryProjectResult {
  if (isAtomCommandInterrupted(result)) return { kind: "interrupted" };
  const error = squashAtomCommandFailure(result);
  return {
    kind: "failed",
    message:
      (isRepositoryError(error) ? error.detail : errorDisplayMessage(error, m)) ??
      m(msg("Something went wrong. Try again.")),
  };
}

/** Adds projects to an environment that keeps them as GitHub repositories, with no folder to pick. */
export function useRepositoryProject(environmentId: EnvironmentId, projectsRoot: string) {
  const m = useMessages();
  const lookup = useAtomQueryRunner(sourceControlEnvironment.repository, { reportFailure: false });
  const startClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const publish = useAtomCommand(sourceControlEnvironment.publishRepository, {
    reportFailure: false,
  });
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });

  const add = async (source: {
    readonly name: string;
    readonly remoteUrl: string;
    readonly nameWithOwner?: string;
  }): Promise<RepositoryProjectResult> => {
    const path = getCloneDestinationPath(projectsRoot, source.name);
    // Another owner's repository of the same name can be a project already.
    const isPathTaken = readProjects().some(
      (project) => project.environmentId === environmentId && project.workspaceRoot === path,
    );
    const result = await startClone({
      environmentId,
      input: {
        projectId: newProjectId(),
        title: source.name,
        createdAt: new Date().toISOString(),
        remoteUrl: source.remoteUrl,
        ...(source.nameWithOwner ? { provider: GITHUB, repository: source.nameWithOwner } : {}),
        destinationPath: isPathTaken
          ? getCloneDestinationPath(
              projectsRoot,
              source.nameWithOwner?.replace("/", "-") ??
                `${source.name}-${newProjectId().slice(0, 4)}`,
            )
          : path,
      },
    });
    return result._tag === "Failure"
      ? failure(result, m)
      : { kind: "added", projectRef: scopeProjectRef(environmentId, result.value.projectId) };
  };

  return {
    add,
    /** Adds a repository named by hand, once GitHub confirms that this account can see it. */
    addNamed: async (nameWithOwner: string): Promise<RepositoryProjectResult> => {
      const found = await lookup({
        environmentId,
        input: { provider: GITHUB, repository: nameWithOwner },
      });
      if (found._tag === "Failure") return failure(found, m);
      return await add({
        name: found.value.nameWithOwner.split("/").at(-1)!,
        nameWithOwner: found.value.nameWithOwner,
        remoteUrl: found.value.url,
      });
    },
    create: async (input: {
      readonly title: string;
      readonly nameWithOwner: string;
      readonly visibility: SourceControlRepositoryVisibility;
    }): Promise<RepositoryProjectResult> => {
      const existing = await lookup({
        environmentId,
        input: { provider: GITHUB, repository: input.nameWithOwner },
      });
      if (existing._tag === "Success") return { kind: "taken" };
      if (isAtomCommandInterrupted(existing)) return { kind: "interrupted" };
      const created = await createNew({ environmentId, input: { name: input.title } });
      if (created._tag === "Failure") return failure(created, m);
      const { projectId, workspaceRoot } = created.value;
      const published = await publish({
        environmentId,
        input: {
          cwd: workspaceRoot,
          provider: GITHUB,
          repository: input.nameWithOwner,
          visibility: input.visibility,
        },
      });
      if (published._tag === "Failure") {
        // Without its repository the project is an empty shell that a second try would duplicate.
        await deleteProject({ environmentId, input: { projectId } });
        return failure(published, m);
      }
      return { kind: "added", projectRef: scopeProjectRef(environmentId, projectId) };
    },
  };
}
