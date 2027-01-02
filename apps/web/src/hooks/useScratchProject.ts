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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";
import { useContext } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";
import { useClientSettings } from "./useSettings";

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
  /** Load-balancing weights, or null when load balancing is off. Weight 0 means "Manual only". */
  readonly loadBalancingWeights: () => Readonly<Record<string, number>> | null;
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

  // The primary (local) environment wins; `fallback` only applies when it offers no scratch root.
  // Machines set to "Manual only" count only when no other machine offers a scratch root.
  const scratchEnvironmentId = (fallback: EnvironmentId | null): EnvironmentId | null => {
    const weights = input.loadBalancingWeights();
    const offers = (environmentId: EnvironmentId | null): environmentId is EnvironmentId =>
      environmentId !== null && scratchWorkspaceRootFor(environmentId) !== null;
    const automatic = (environmentId: EnvironmentId | null) =>
      offers(environmentId) && weights?.[environmentId] !== 0;
    const pick = (eligible: (environmentId: EnvironmentId | null) => boolean) => {
      const primary = input.primaryEnvironmentId();
      if (eligible(primary)) return primary;
      if (eligible(fallback)) return fallback;
      const offering = [...input.environments()].filter((entry) => eligible(entry.environmentId));
      return offering.length === 1 ? (offering[0]?.environmentId ?? null) : null;
    };
    const automaticOffering = [...input.environments()].filter((entry) =>
      automatic(entry.environmentId),
    );
    if (automaticOffering.length === 0) return pick(offers);
    // Where a Manual-only primary or fallback would have been picked, an automatic machine takes over.
    const manualOnlyWouldWin = offers(input.primaryEnvironmentId()) || offers(fallback);
    return (
      pick(automatic) ?? (manualOnlyWouldWin ? (automaticOffering[0]?.environmentId ?? null) : null)
    );
  };

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle?: string,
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
  const loadBalancingWeights = useClientSettings((settings) =>
    settings.loadBalancingEnabled ? settings.loadBalancingWeights : null,
  );
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primaryEnvironmentId,
    loadBalancingWeights: () => loadBalancingWeights,
    registry,
    handleNewThread,
  });
}
