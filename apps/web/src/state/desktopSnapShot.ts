import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { DesktopSnapShotState } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { getDesktopSnapShotBridge } from "../lib/desktopSnapShot";

export interface SnapShotSetupError {
  readonly title: string;
  readonly message: string;
}

export function snapShotSetupError(title: string, error: unknown): SnapShotSetupError {
  return { title, message: thrownErrorMessage(error, m) ?? m(msg("Try again.")) };
}

export interface DesktopSnapShotLoad {
  readonly state: DesktopSnapShotState | null;
  /** Why the last background read (load, focus, shortcut change) failed; a later success clears it. */
  readonly refreshError: SnapShotSetupError | null;
}

const EMPTY_LOAD: DesktopSnapShotLoad = { state: null, refreshError: null };

// Only the newest read lands, so a slow answer cannot regress the state. Dropping the atom bumps
// both counters, so a read that was in flight when the page closed does not seed the next visit.
let stateRequestId = 0;
let mountGeneration = 0;
let latestRefresh: Promise<DesktopSnapShotState | undefined> | undefined;

/**
 * The desktop capture state. Reading it starts a load, then re-reads on window focus (the user
 * may have changed OS permissions) and when the desktop reports a shortcut change.
 */
export const desktopSnapShotAtom = Atom.writable(
  (get): DesktopSnapShotLoad => {
    get.addFinalizer(() => {
      stateRequestId++;
      mountGeneration++;
      latestRefresh = undefined;
    });
    const bridge = getDesktopSnapShotBridge();
    if (!bridge) return EMPTY_LOAD;
    const refresh = () =>
      void refreshDesktopSnapShotState(get.registry, (error) => {
        get.setSelf({
          ...Option.getOrElse(get.self<DesktopSnapShotLoad>(), () => EMPTY_LOAD),
          refreshError: snapShotSetupError(m(msg("Couldn't check capture setup")), error),
        });
      });
    window.addEventListener("focus", refresh);
    get.addFinalizer(() => window.removeEventListener("focus", refresh));
    get.addFinalizer(
      bridge.onSnapShotEvent((event) => {
        if (event.type === "shortcut-changed") refresh();
      }),
    );
    refresh();
    return EMPTY_LOAD;
  },
  (ctx, value: DesktopSnapShotLoad) => ctx.setSelf(value),
).pipe(Atom.withLabel("desktop:snap-shot:state"));

/**
 * Reads the capture state now and stores it. `onError` hears only a failure of the newest read; a
 * superseded read resolves to the newest read's result, or `undefined` once its mount has ended.
 */
export function refreshDesktopSnapShotState(
  registry: AtomRegistry.AtomRegistry,
  onError: (error: unknown) => void,
): Promise<DesktopSnapShotState | undefined> {
  const bridge = getDesktopSnapShotBridge();
  if (!bridge) return Promise.resolve(undefined);
  const requestId = ++stateRequestId;
  const generation = mountGeneration;
  const run = (async (): Promise<DesktopSnapShotState | undefined> => {
    try {
      const next = await bridge.getSnapShotState();
      if (requestId !== stateRequestId)
        return generation === mountGeneration ? latestRefresh : undefined;
      registry.set(desktopSnapShotAtom, { state: next, refreshError: null });
      return next;
    } catch (error) {
      if (requestId !== stateRequestId)
        return generation === mountGeneration ? latestRefresh : undefined;
      onError(error);
      return undefined;
    }
  })();
  if (requestId === stateRequestId) latestRefresh = run;
  return run;
}
