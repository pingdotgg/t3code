import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

/** The menu action the renderer answers by confirming that agents stopped. */
export const AGENT_STOP_ACTION = "stop-agents";
/** Global while computer use is on, so the user can stop agents from inside any app. */
export const AGENT_STOP_ACCELERATOR = "Control+Option+Command+Escape";

/**
 * Stops agents from the main process, so the stop lands even while no window is open. An open
 * window also hears the menu action to confirm it; none is opened just for that.
 */
export const stopAgents = Effect.gen(function* () {
  const host = yield* Effect.serviceOption(DesktopBrowserHost.DesktopBrowserHost);
  if (Option.isSome(host)) yield* host.value.stopAgentControl;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow
    .dispatchMenuAction(AGENT_STOP_ACTION, { reveal: Option.isNone(host) })
    .pipe(Effect.ignore);
});
