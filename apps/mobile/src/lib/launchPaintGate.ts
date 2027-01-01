import { runEach, runIsolated } from "@t3tools/client-runtime/platform";
import type { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Atom from "effect/reactivity/Atom";

/**
 * The longest a launch holds messages. The splash covers the app until the gate opens, so nobody
 * sees the wait, and the splash has its own limit of 1.5 s from when App mounts. This one is for a
 * splash that never hides: a slow phone must not reach it while the first rows still lay out.
 */
export const LAUNCH_PAINT_LIMIT_MS = 3_000;

/** How long the gate may stay shut, on `performance.now()`; undefined while it is open. */
let shutUntil: number | undefined;
const waiting = new Set<() => void>();

/**
 * Holds what hosts send until the first frame is on its way to the screen. Handling the answers of
 * many machines keeps the JS thread from telling that the rows are laid out, which the splash waits
 * for. Requests still leave, so the hosts work on their answers meanwhile.
 */
export function shutLaunchPaintGate(): void {
  shutUntil = performance.now() + LAUNCH_PAINT_LIMIT_MS;
  setTimeout(openLaunchPaintGate, LAUNCH_PAINT_LIMIT_MS);
}

export function openLaunchPaintGate(): void {
  shutUntil = undefined;
  const ready = [...waiting];
  waiting.clear();
  // Each answer changes atoms while it is handled. What reads all machines is rebuilt once.
  // Its readers run at its end, and an error there must not stop what opened the gate.
  runIsolated(() => Atom.batch(() => runEach(ready, (run) => run())));
}

/**
 * An app that is left has no first frame to protect, and Android stops the timer that ends the
 * wait. Only a change counts: an Android launch starts in the background, until its screen attaches.
 */
export const openLaunchPaintGateInBackground = (
  appState: Pick<BackgroundActivity.AppStateSource, "onChange">,
): (() => void) =>
  appState.onChange((state) => {
    if (state === "background") openLaunchPaintGate();
  });

// The clock too: Android stops timers when the app is left during its launch.
const isShut = () => {
  if (shutUntil !== undefined && performance.now() >= shutUntil) openLaunchPaintGate();
  return shutUntil !== undefined;
};

/** For work that the first answers need and that no row shows. Resolves at once after the launch. */
export const whenLaunchPainted = (): Promise<void> =>
  isShut() ? new Promise((resolve) => waiting.add(resolve)) : Promise.resolve();

/** Passes one socket's messages on in their order, after the gate opens. */
export function holdMessagesForLaunch<Message>(deliver: (message: Message) => void) {
  let held: Array<Message> = [];
  /** For a socket that closes or fails: what came before that goes first. */
  const flush = () => {
    waiting.delete(flush);
    const messages = held;
    held = [];
    runEach(messages, deliver);
  };
  return {
    flush,
    receive: (message: Message) => {
      if (!isShut()) {
        deliver(message);
        return;
      }
      held.push(message);
      waiting.add(flush);
    },
  };
}

/** `holdMessagesForLaunch` for React Native's own socket, which gives listeners every event this way. */
export function holdSocketForLaunch<Event extends { readonly type: string }>(socket: {
  dispatchEvent(event: Event): boolean;
}): void {
  const dispatch = socket.dispatchEvent.bind(socket);
  const messages = holdMessagesForLaunch(dispatch);
  socket.dispatchEvent = (event) => {
    if (event.type === "message") {
      messages.receive(event);
      return true;
    }
    messages.flush();
    return dispatch(event);
  };
}
