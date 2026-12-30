import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { TandemBubble, TandemSessionPath } from "@t3tools/contracts/tandemSession";
import type * as Atom from "effect/reactivity/Atom";
import { type Msg, msg } from "gt-i18n";

import type { EnvironmentRegistry } from "./connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./state/runtime.ts";
import { hasTandemLiveSession, hasTandemPill, isTandemEnabled } from "./tandemSettings.ts";

/** Tandem's live session on one environment: its board, and the two ways to end work on it. */
export function createTandemBoardAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    board: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:desktop:tandem-board",
      tag: WS_METHODS.desktopTandemBoardSubscribe,
    }),
    pop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:desktop:tandem-bubble-pop",
      tag: WS_METHODS.desktopTandemBubblePop,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:desktop:tandem-session-stop",
      tag: WS_METHODS.desktopTandemSessionStop,
    }),
  };
}

export const hasTandemBoard = (
  config: Pick<ServerConfig, "featureFlags" | "settings" | "environment"> | null | undefined,
): boolean =>
  isTandemEnabled(config) &&
  hasTandemLiveSession(config) &&
  config?.settings.tandemLiveSession === true;

/** Whether there is a pill on this server's screen to open. */
export const showsTandemPill = (config: Parameters<typeof hasTandemBoard>[0]): boolean =>
  hasTandemPill(config) || hasTandemBoard(config);

/** Who hears the user and decides what their words mean. */
export const tandemPathLabel = (path: TandemSessionPath): string | Msg => {
  switch (path) {
    case "call":
      return msg("Connected through TruSphere");
    case "fallback":
      return msg("Using your own subscription");
    case "thread":
      return msg("Sending requests to Tandem's thread");
  }
};

/** The session can stop it; a promoted bubble is a normal thread, and a landed one is over. */
export const isTandemBubbleWorking = ({ state }: TandemBubble): boolean =>
  state !== "landed" && state !== "promoted";

/** Its status, then the last thing it found. */
export const tandemBubbleLine = ({ status, findings }: TandemBubble): string =>
  [status, findings.at(-1)].filter(Boolean).join(" · ");

/** What taking a bubble off the board means to the user: ending its work, or tidying it away. */
export const tandemBubblePopLabel = (bubble: TandemBubble): string | Msg =>
  isTandemBubbleWorking(bubble)
    ? msg({ context: "verb, stops one piece of Tandem's work" })`End`
    : msg({ context: "verb, removes a finished item from a list" })`Clear`;
