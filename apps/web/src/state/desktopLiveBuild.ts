import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopBridge,
  DesktopLiveBuildResult,
  DesktopLiveBuildState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";

type DesktopLiveBuildBridge = DesktopBridge["liveBuild"];

// Session storage outlives the reload that loads an upgraded build, and ends with the window.
const AWAITING_RELOAD_KEY = "t3code:live-build:awaiting-reload";
const REPORTED_FAILURE_KEY = "t3code:live-build:reported-failure";

function getDesktopLiveBuildBridge(): DesktopLiveBuildBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge?.liveBuild;
}

const shellOutdatedNote = (state: DesktopLiveBuildState) =>
  state.shellOutdated
    ? m(msg("Changes to the desktop shell (apps/desktop) still need a reinstall."))
    : undefined;

function toastFailure(description: string | null): void {
  toastManager.add({
    type: "error",
    title: m(msg("Upgrade failed")),
    ...(description === null ? {} : { description }),
  });
}

/**
 * Reports what the first state of a loaded window says: the upgrade that reloaded it, or a build
 * the app had to drop. A standing failure shows once, not on every reload.
 */
function reportAfterLoad(state: DesktopLiveBuildState): void {
  if (!state.available) return;
  const awaited = sessionStorage.getItem(AWAITING_RELOAD_KEY) !== null;
  sessionStorage.removeItem(AWAITING_RELOAD_KEY);
  if (state.message !== null) {
    if (sessionStorage.getItem(REPORTED_FAILURE_KEY) === state.message) return;
    sessionStorage.setItem(REPORTED_FAILURE_KEY, state.message);
    toastFailure(state.message);
  } else if (awaited) {
    const description = shellOutdatedNote(state);
    toastManager.add({
      type: "success",
      title: m(msg("Upgraded to the latest build")),
      ...(description === undefined ? {} : { description }),
    });
  }
}

export function createDesktopLiveBuildStateAtom(
  getBridge: () => Pick<DesktopLiveBuildBridge, "getState" | "onState"> | undefined,
  onLoaded: (state: DesktopLiveBuildState) => void = () => {},
) {
  const states = Stream.callback<DesktopLiveBuildState | null>((queue) =>
    Effect.gen(function* () {
      const bridge = getBridge();
      if (!bridge) {
        Queue.offerUnsafe(queue, null);
        return yield* Effect.never;
      }

      let receivedState = false;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          bridge.onState((state) => {
            receivedState = true;
            Queue.offerUnsafe(queue, state);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );

      // A state that cannot be read leaves the button hidden.
      const initialState = yield* Effect.promise(() => bridge.getState().catch(() => null));
      if (initialState !== null) {
        if (!receivedState) Queue.offerUnsafe(queue, initialState);
        onLoaded(initialState);
      }

      return yield* Effect.never;
    }),
  );

  return Atom.make(states, { initialValue: null }).pipe(
    Atom.keepAlive,
    Atom.withLabel("desktop:live-build-state"),
  );
}

const desktopLiveBuildStateAtom = createDesktopLiveBuildStateAtom(
  getDesktopLiveBuildBridge,
  reportAfterLoad,
);

/** Null outside the desktop app, and until the app answers. */
export function useDesktopLiveBuildState(): DesktopLiveBuildState | null {
  return AsyncResult.getOrElse(useAtomValue(desktopLiveBuildStateAtom), () => null);
}

/** Runs one request and reports how it ended. An applied build reloads the window instead. */
async function request(
  send: () => Promise<DesktopLiveBuildResult>,
): Promise<DesktopLiveBuildResult["outcome"] | null> {
  sessionStorage.setItem(AWAITING_RELOAD_KEY, "1");
  const settled = await settlePromise(send);
  // The reloaded window reports an applied build; this one is about to go away.
  if (settled._tag === "Success" && settled.value.outcome === "applied") return "applied";
  sessionStorage.removeItem(AWAITING_RELOAD_KEY);
  if (settled._tag === "Failure") {
    toastFailure(thrownErrorMessage(squashAtomCommandFailure(settled)));
    return null;
  }
  const { outcome, state } = settled.value;
  if (outcome === "failed") {
    toastFailure(state.message);
  } else if (outcome === "unchanged") {
    toastManager.add({
      type: "info",
      title: m(msg("Already up to date")),
      description: [
        m(msg("The app already runs the latest build of its source checkout.")),
        shellOutdatedNote(state),
      ]
        .filter((line) => line !== undefined)
        .join(" "),
    });
  } else if (outcome === "busy") {
    toastManager.add({ type: "info", title: m(msg("An upgrade is already running")) });
  }
  return outcome;
}

/**
 * The upgrade button's whole flow: build the source checkout and apply it. A build that changes
 * the backend restarts it only after `confirmRestart`, since that interrupts running tasks.
 */
export async function upgradeFromSource(confirmRestart: () => Promise<boolean>): Promise<void> {
  const bridge = getDesktopLiveBuildBridge();
  if (!bridge) return;
  sessionStorage.removeItem(REPORTED_FAILURE_KEY);
  if ((await request(() => bridge.upgrade())) !== "restart-required") return;
  const confirmed = await settlePromise(confirmRestart);
  if (confirmed._tag === "Failure" || !confirmed.value) {
    toastManager.add({
      type: "info",
      title: m(msg("The upgrade is built")),
      description: m(msg("It takes effect after a backend restart. Upgrade again when ready.")),
    });
    return;
  }
  await request(() => bridge.restart());
}
