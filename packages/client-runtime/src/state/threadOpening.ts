import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

/**
 * How long a held thread waits for its machine to connect. Once connected the hold has no limit:
 * the server's completion marker, an error or a lost connection always ends the catch-up.
 */
export const OPENING_CONNECT_LIMIT_MS = 3_000;

const isCatchingUp = (state: EnvironmentThreadState) =>
  state.catchUpPending === true && (state.status === "live" || state.status === "synchronizing");

/** Whether the thread went on since `projection` was kept. A rename or a settle adds no messages. */
function hasGainedMessages(
  shell: EnvironmentThreadShell["source"],
  projection: OrchestrationV2ThreadProjection,
) {
  if (!DateTime.isGreaterThan(shell.updatedAt, projection.updatedAt)) return false;
  const latestRun = projection.runs.findLast((run) => run.id === shell.latestRunId);
  return latestRun === undefined || latestRun.completedAt === null;
}

/**
 * True while a reopened thread's kept messages wait for the ones it gained since: painting them
 * first shows the old end, then jumps. An opening lasts from the atom's first reader to its last,
 * so only the open thread's screen may read it.
 */
export function createThreadOpeningHoldAtom(input: {
  readonly stateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly connectionPhaseAtom: (
    environmentId: ScopedThreadRef["environmentId"],
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
}) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    const stateAtom = input.stateAtom(ref);
    const shellAtom = input.threadShellAtom(ref);
    return Atom.make((get) => {
      const { registry } = get;
      const opensBehind = (state: EnvironmentThreadState) => {
        const shell = registry.get(shellAtom);
        return (
          shell !== null &&
          isCatchingUp(state) &&
          Option.exists(state.data, (projection) => hasGainedMessages(shell.source, projection))
        );
      };

      let holding = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        clearTimeout(timer);
        unsubscribe();
      };
      const release = () => {
        stop();
        get.setSelf(false);
      };
      const hold = () => {
        holding = true;
        // oxlint-disable-next-line effecttsgo/global-timers -- An atom's finalizer clears it.
        timer = setTimeout(() => {
          const phase = registry.get(input.connectionPhaseAtom(ref.environmentId));
          if (phase !== "connected") release();
        }, OPENING_CONNECT_LIMIT_MS);
      };
      const unsubscribe = registry.subscribe(stateAtom, (state) => {
        if (holding) {
          if (!isCatchingUp(state)) release();
        } else if (opensBehind(state)) {
          hold();
          get.setSelf(true);
        } else if (Option.isSome(state.data)) {
          stop();
        }
      });
      get.addFinalizer(stop);

      const opening = registry.get(stateAtom);
      if (opensBehind(opening)) hold();
      else if (Option.isSome(opening.data)) stop();
      return holding;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-opening-hold:${key}`));
  });
  return (ref: ScopedThreadRef) => family(threadKey(ref));
}
