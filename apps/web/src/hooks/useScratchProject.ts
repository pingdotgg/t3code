import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  type OfflineScratchProjects,
  openScratchProjectOrCached,
  scratchProjectAvailability,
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
import { useOfflineScratchProjects } from "~/state/entities";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { environmentProjects, projectEnvironment } from "~/state/projects";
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
  readonly offlineScratchProjects: () => OfflineScratchProjects;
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
  const pickEnvironment = (
    fallback: EnvironmentId | null,
    offers: (environmentId: EnvironmentId) => boolean,
  ): EnvironmentId | null => {
    const primary = input.primaryEnvironmentId();
    if (primary !== null && offers(primary)) return primary;
    if (fallback !== null && offers(fallback)) return fallback;
    const offering = [...input.environments()].filter((entry) => offers(entry.environmentId));
    return offering.length === 1 ? (offering[0]?.environmentId ?? null) : null;
  };

  const scratchEnvironmentId = (fallback: EnvironmentId | null): EnvironmentId | null => {
    const connected = pickEnvironment(fallback, (id) => scratchWorkspaceRootFor(id) !== null);
    const offlineProjects = input.offlineScratchProjects();
    if (connected !== null || offlineProjects.size === 0) return connected;
    // Several connected environments with no clear winner stay a choice for the user.
    for (const entry of input.environments()) {
      if (scratchWorkspaceRootFor(entry.environmentId) !== null) return null;
    }
    return pickEnvironment(fallback, (id) => {
      const environment = findEnvironment(id);
      return scratchProjectAvailability({
        connected: environment?.connection.phase === "connected",
        serverConfig: environment?.serverConfig,
        offlineProject: offlineProjects.get(id),
      }).ready;
    });
  };

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle?: string,
  ): Promise<EnvironmentProject | null> => {
    const command = projectEnvironment.openScratch;
    const result = await openScratchProjectOrCached({
      offlineProject: input.offlineScratchProjects().get(environmentId),
      readCached: () =>
        input.registry.get(environmentProjects.cachedScratchProjectAtom(environmentId)),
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

  /** Resolves to whether a draft is now open, which it also is when an empty one was reused. */
  const startScratchThread = async (environmentId: EnvironmentId): Promise<boolean> => {
    const project = await openScratchProject(environmentId);
    if (!project) return false;
    try {
      return (
        (await input.handleNewThread(scopeProjectRef(project.environmentId, project.id))) != null
      );
    } catch (error) {
      await reportScratchFailure(error);
      return false;
    }
  };

  return { scratchWorkspaceRootFor, scratchEnvironmentId, openScratchProject, startScratchThread };
}

export function useScratchProject() {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const offlineScratchProjects = useOfflineScratchProjects();
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primaryEnvironmentId,
    offlineScratchProjects: () => offlineScratchProjects,
    registry,
    handleNewThread,
  });
}
