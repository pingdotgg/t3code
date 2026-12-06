import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { useContext } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";

function reportScratchFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

type ScratchEnvironment = {
  readonly environmentId: EnvironmentId;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: Pick<ServerConfig, "scratchWorkspaceRoot"> | null;
};

export function createScratchProjectActions(input: {
  readonly environments: () => Iterable<ScratchEnvironment>;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  readonly catalogReady?: boolean;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly handleNewThread: NewThreadHandler;
}) {
  const scratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    let environment: ScratchEnvironment | undefined;
    for (const entry of input.environments()) {
      if (entry.environmentId === environmentId) environment = entry;
    }
    return availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  };

  const scratchTarget = (fallback: EnvironmentId | null) => {
    const environments = [...input.environments()];
    const primary = input.primaryEnvironmentId();
    const select = (candidates: ScratchEnvironment[]) =>
      candidates.find((entry) => entry.environmentId === primary) ??
      candidates.find((entry) => entry.environmentId === fallback) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    const ready = environments.filter(
      (entry) => availableScratchWorkspaceRoot(entry.connection.phase, entry.serverConfig) !== null,
    );
    const target = select(ready);
    if (target) return { environmentId: target.environmentId, pending: false };

    const waiting = environments.filter(
      ({ connection, serverConfig }) =>
        connection.phase === "connecting" ||
        connection.phase === "reconnecting" ||
        (connection.phase === "connected" && serverConfig === null),
    );
    return {
      environmentId: null,
      pending: input.catalogReady === false || !!select([...ready, ...waiting]),
    };
  };

  const scratchEnvironmentId = (fallback: EnvironmentId | null) =>
    scratchTarget(fallback).environmentId;

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle = m(msg("Could not start without a project")),
  ): Promise<EnvironmentProject | null> => {
    const command = projectEnvironment.openScratch;
    const result = await runAtomCommand(
      input.registry,
      command,
      { environmentId, input: {} },
      { label: command.label, reportFailure: false, reportDefect: true },
    );
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      reportScratchFailure(failureTitle, squashAtomCommandFailure(result));
    }
    return null;
  };

  const startScratchThread = async (environmentId: EnvironmentId) => {
    const project = await openScratchProject(environmentId);
    if (project) {
      await input
        .handleNewThread(scopeProjectRef(project.environmentId, project.id))
        .catch((error: unknown) =>
          reportScratchFailure(m(msg("Could not start without a project")), error),
        );
    }
  };

  return {
    scratchWorkspaceRootFor,
    scratchTarget,
    scratchEnvironmentId,
    openScratchProject,
    startScratchThread,
  };
}

export function useScratchProject() {
  const { environments, isReady } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    catalogReady: isReady,
    primaryEnvironmentId: () => primaryEnvironmentId,
    registry,
    handleNewThread,
  });
}
