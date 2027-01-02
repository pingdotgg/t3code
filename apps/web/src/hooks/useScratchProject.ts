import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  canOpenScratchProject,
  findCachedScratchProject,
  openScratchProjectOrCached,
} from "@t3tools/client-runtime/state/scratch-project";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";
import { useContext } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useProjects } from "~/state/entities";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";

async function reportScratchFailure(error: unknown, title?: string) {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: title ?? m(msg("Could not start without a project")),
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

type ScratchEnvironment = Pick<EnvironmentPresentation, "connection" | "serverConfig"> & {
  readonly environmentId: EnvironmentId;
};

export function createScratchProjectActions(input: {
  readonly environments: () => Iterable<ScratchEnvironment>;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  readonly projects: () => ReadonlyArray<EnvironmentProject>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly handleNewThread: NewThreadHandler;
}) {
  const findEnvironment = (environmentId: EnvironmentId | null) => {
    let environment: ScratchEnvironment | undefined;
    for (const entry of input.environments()) {
      if (entry.environmentId === environmentId) environment = entry;
    }
    return environment;
  };

  const scratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    const environment = findEnvironment(environmentId);
    return availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  };

  // The primary (local) environment wins; `fallback` only applies when it offers no scratch root.
  const pickScratchEnvironment = (
    fallback: EnvironmentId | null,
    offers: (environment: ScratchEnvironment) => boolean,
  ): EnvironmentId | null => {
    const offering = new Set(
      [...input.environments()].filter(offers).map((environment) => environment.environmentId),
    );
    const primary = input.primaryEnvironmentId();
    if (primary !== null && offering.has(primary)) return primary;
    if (fallback !== null && offering.has(fallback)) return fallback;
    return offering.size === 1 ? ([...offering][0] ?? null) : null;
  };

  const scratchEnvironmentId = (fallback: EnvironmentId | null): EnvironmentId | null =>
    pickScratchEnvironment(
      fallback,
      (environment) =>
        availableScratchWorkspaceRoot(environment.connection.phase, environment.serverConfig) !==
        null,
    ) ??
    pickScratchEnvironment(fallback, (environment) =>
      canOpenScratchProject(
        {
          environmentId: environment.environmentId,
          connectionState: environment.connection.phase,
        },
        environment.serverConfig,
        input.projects(),
      ),
    );

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle?: string,
  ): Promise<EnvironmentProject | null> => {
    const command = projectEnvironment.openScratch;
    const result = await openScratchProjectOrCached({
      connected: findEnvironment(environmentId)?.connection.phase === "connected",
      cached: findCachedScratchProject(input.projects(), environmentId),
      open: () =>
        runAtomCommand(
          input.registry,
          command,
          { environmentId, input: {} },
          { label: command.label, reportFailure: false, reportDefect: true },
        ),
    });
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      await reportScratchFailure(squashAtomCommandFailure(result), failureTitle);
    }
    return null;
  };

  const startScratchThread = async (environmentId: EnvironmentId) => {
    const project = await openScratchProject(environmentId);
    if (project) {
      await input
        .handleNewThread(scopeProjectRef(project.environmentId, project.id))
        .catch((error: unknown) => reportScratchFailure(error));
    }
  };

  return { scratchWorkspaceRootFor, scratchEnvironmentId, openScratchProject, startScratchThread };
}

export function useScratchProject() {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primaryEnvironmentId,
    projects: () => projects,
    registry,
    handleNewThread,
  });
}
