import { useAtomValue } from "@effect/atom-react";
import type { RunViewContext } from "@t3tools/client-runtime/runs/presentation";
import type { EnvironmentId, PluginLiveState, PluginRun, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { useNowMinuteMs } from "../../lib/clock";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import {
  runConnection,
  runForThread,
  type EnvironmentRunsState,
  type RunForThread,
} from "./runPage.logic";
import { runsEnvironment } from "./runsState";

export type { EnvironmentRunsState, RunForThread };

const EMPTY_LIVE_STATE: PluginLiveState = {
  asOf: "1970-01-01T00:00:00.000Z",
  initiatives: [],
  children: [],
  decisions: [],
  waitingThreadIds: [],
};

export function useEnvironmentRuns(environmentId: EnvironmentId | null): EnvironmentRunsState {
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : runsEnvironment.liveStateAtomFamily({ environmentId, input: {} }),
  );
  if (environmentId === null) return { kind: "ready", live: EMPTY_LIVE_STATE };
  if (query.error !== null) return { kind: "failed", refresh: query.refresh };
  if (query.data === null) return { kind: "loading" };
  return { kind: "ready", live: query.data };
}

export function useRunForThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): RunForThread {
  return runForThread(useEnvironmentRuns(environmentId), threadId);
}

export function useRunViewContext(
  environmentId: EnvironmentId,
  live: PluginLiveState,
): RunViewContext {
  const now = useNowMinuteMs();
  const phase = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (presentation) => presentation?.connection.phase ?? null,
  );
  const claudeProvider = useAtomValue(
    environmentPresentations.providersByEnvironmentAtom,
    (providers) =>
      providers.get(environmentId)?.find((provider) => provider.driver === "claudeAgent") ?? null,
  );
  return { now, connection: runConnection(phase, live.asOf), claudeProvider };
}

/** Runs per requested environment with live state. */
export function useRunsByEnvironment(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyMap<EnvironmentId, ReadonlyArray<PluginRun>> {
  const runsByEnvironment = useMemo(
    () =>
      Atom.make((get) => {
        const runs = new Map<EnvironmentId, ReadonlyArray<PluginRun>>();
        for (const environmentId of environmentIds) {
          const result = get(runsEnvironment.liveStateAtomFamily({ environmentId, input: {} }));
          if (AsyncResult.isSuccess(result)) runs.set(environmentId, result.value.runs ?? []);
        }
        return runs;
      }),
    [environmentIds],
  );
  return useAtomValue(runsByEnvironment);
}
