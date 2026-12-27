import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

// Past this a slow link shows the kept messages rather than an empty timeline.
const CATCH_UP_HOLD_MS = 1_500;

type ListedThread = Pick<EnvironmentThreadShell, "latestRun" | "updatedAt">;

/** Whether the list row shows run activity the kept thread lacks; a rename or a pin is none. */
function missedRunActivity(
  kept: Pick<OrchestrationV2ThreadProjection, "runs" | "updatedAt">,
  row: ListedThread | null,
): boolean {
  if (!row?.latestRun || Date.parse(row.updatedAt) <= DateTime.toEpochMillis(kept.updatedAt)) {
    return false;
  }
  const { runId } = row.latestRun;
  const run = kept.runs.findLast((candidate) => candidate.id === runId);
  return run === undefined || run.completedAt === null;
}

type Opening = "opened" | { readonly sequence: number; readonly until: number };

/**
 * True while a thread that just opened shows kept messages its list row has moved past. A timeline
 * opening at its end stays invisible meanwhile, so it does not paint its old end and then jump to
 * the new one. Decided once per opening: messages that arrive later never hide the timeline.
 */
export function createThreadCatchingUpAtom(input: {
  readonly stateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<ListedThread | null>;
}) {
  const openingFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): Opening => {
      const previous = Option.getOrUndefined(get.self<Opening>());
      if (previous === "opened") return previous;
      const { data, error, sequence } = get(input.stateAtom(ref));
      if (Option.isNone(data) || Option.isSome(error)) return "opened";
      const now = performance.now();
      const opening = previous ?? { sequence, until: now + CATCH_UP_HOLD_MS };
      if (
        sequence !== opening.sequence ||
        now >= opening.until ||
        !missedRunActivity(data.value, get.once(input.threadShellAtom(ref)))
      ) {
        return "opened";
      }
      // oxlint-disable-next-line effecttsgo/global-timers -- Atoms recompute outside an Effect runtime
      const timer = setTimeout(() => get.setSelf("opened"), opening.until - now);
      get.addFinalizer(() => clearTimeout(timer));
      return opening;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-opening:${key}`));
  });
  const catchingUpFamily = Atom.family((key: string) =>
    Atom.make((get) => get(openingFamily(key)) !== "opened").pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-catching-up:${key}`),
    ),
  );
  return (ref: ScopedThreadRef) => catchingUpFamily(threadKey(ref));
}
