import { useAtomValue } from "@effect/atom-react";
import {
  runStatus,
  runsAvailability,
  type RunStatus,
} from "@t3tools/client-runtime/runs/presentation";
import type {
  EnvironmentId,
  PluginLiveState,
  PluginRun,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { cliSessionTakeOver } from "~/components/cliSession.logic";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cliSessionForThread } from "~/pluginCards/live/liveStateIndex";
import { pluginLiveStateAtomFamily } from "~/rpc/pluginCards";
import { useEnvironment } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";

import { toRunConnection, wavesMerged } from "./runView.logic";

// Per environment so a provider push for another environment does not re-render run rows.
const claudeProviderAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ServerProvider | null =>
      get(environmentPresentations.providersByEnvironmentAtom)
        .get(environmentId)
        ?.find((provider) => provider.driver === "claudeAgent") ?? null,
  ),
);

// The same keyed subscription the sidebar and cards read, so this opens no second stream.
const readLiveState = (
  get: Atom.AtomContext,
  environmentId: EnvironmentId,
): PluginLiveState | null =>
  Option.getOrNull(AsyncResult.value(get(pluginLiveStateAtomFamily({ environmentId, input: {} }))));

const steeringReadyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean => {
    const live = readLiveState(get, environmentId);
    if (live === null) return false;
    const availability = runsAvailability(live, get(claudeProviderAtom(environmentId)));
    return availability.kind === "ready" && availability.steering;
  }),
);

const takeOverAvailableAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((threadId: ThreadId) =>
    Atom.make((get): boolean => {
      const session = cliSessionForThread(readLiveState(get, environmentId), threadId);
      return session !== null && cliSessionTakeOver(session) === "available";
    }),
  ),
);

const NOT_AVAILABLE = Atom.make(false);

const wavesMergedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((slug: string) =>
    Atom.make((get) => {
      const live = readLiveState(get, environmentId);
      // Not `liveInitiative`: it skips closed initiatives, and a closed pair's usually is.
      const initiative = live?.initiatives.find((candidate) => candidate.slug === slug);
      const next = initiative ? wavesMerged(initiative.wave) : null;
      const previous = Option.getOrNull(get.self<ReturnType<typeof wavesMerged>>());
      return previous !== null &&
        next !== null &&
        previous.settled === next.settled &&
        previous.total === next.total
        ? previous
        : next;
    }),
  ),
);

/**
 * @public
 * The one place a run's status is built, so the sidebar rows and the Run view never disagree.
 */
export function useRunStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun;
  readonly live: PluginLiveState;
}): RunStatus {
  const { environmentId, run, live } = input;
  const connection = useEnvironment(environmentId)?.connection ?? {
    phase: "offline",
    error: null,
    traceId: null,
  };
  const claudeProvider = useAtomValue(claudeProviderAtom(environmentId));
  const now = Date.parse(`${useNowMinute()}:00Z`);
  return runStatus(run, {
    now,
    connection: toRunConnection(connection, live.asOf),
    claudeProvider,
  });
}

export function useRunSteeringReady(environmentId: EnvironmentId): boolean {
  return useAtomValue(steeringReadyAtom(environmentId));
}

export function useRunTakeOverAvailable(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): boolean {
  return useAtomValue(
    threadId === null ? NOT_AVAILABLE : takeOverAvailableAtom(environmentId)(threadId),
  );
}

export function useRunWavesMerged(environmentId: EnvironmentId, slug: string) {
  return useAtomValue(wavesMergedAtom(environmentId)(slug));
}
