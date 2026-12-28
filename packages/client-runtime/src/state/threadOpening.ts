import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { SYNCING_SHOW_DELAY_MS } from "./steadyShells.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

/**
 * True while a reopened thread's kept messages wait for the ones it gained since. A timeline that
 * opens at its end holds its rows until then, or it paints the old end and jumps to the new one.
 * The kept messages show after `SYNCING_SHOW_DELAY_MS` anyway, so a slow host never hides them.
 *
 * An opening lasts from the atom's first reader to its last, so only the timeline may read it.
 */
export function createThreadOpeningHoldAtom(input: {
  readonly stateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    const stateAtom = input.stateAtom(ref);
    const shellAtom = input.threadShellAtom(ref);
    return Atom.make((get) => {
      const { registry } = get;
      // Only messages kept in memory open as live; a saved copy shows at once and reads as syncing.
      const isBehind = (state: EnvironmentThreadState) => {
        const shell = registry.get(shellAtom);
        return (
          shell !== null &&
          state.status === "live" &&
          Option.exists(state.data, (projection) =>
            DateTime.isGreaterThan(shell.source.updatedAt, projection.updatedAt),
          )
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
        timer = setTimeout(release, SYNCING_SHOW_DELAY_MS);
      };
      const unsubscribe = registry.subscribe(stateAtom, (state) => {
        if (holding) {
          // The kept messages can be published again before the new ones arrive.
          if (state.status !== "synchronizing" && !isBehind(state)) release();
        } else if (isBehind(state)) {
          hold();
          get.setSelf(true);
        } else if (Option.isSome(state.data)) {
          stop();
        }
      });
      get.addFinalizer(stop);

      const opening = registry.get(stateAtom);
      if (isBehind(opening)) hold();
      else if (Option.isSome(opening.data)) stop();
      return holding;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-opening-hold:${key}`));
  });
  return (ref: ScopedThreadRef) => family(threadKey(ref));
}
