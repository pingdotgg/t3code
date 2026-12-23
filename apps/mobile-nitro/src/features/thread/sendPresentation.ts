import {
  type ActiveTurnComposerAction,
  alternateComposerDispatchAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { msg, type Msg } from "gt-i18n";

import { m as mNow, type MessageResolver } from "../../i18n/messages.ts";

/** apps/mobile's composerSendPresentation: what Send does, with the menu's other choice. */
export interface ComposerSendPresentation {
  readonly label: string;
  readonly icon: string;
  readonly action: ActiveTurnComposerAction | null;
  readonly alternate: ActiveTurnComposerAction | null;
}

const ACTION_LABEL: Record<ActiveTurnComposerAction, string | Msg> = {
  queue: msg({ context: "verb, sends the message after the current turn" })`Queue`,
  "next-tool": msg({ context: "sends the message after the next tool call" })`After next tool`,
  steer: msg({ context: "verb, sends the message into the running turn" })`Steer`,
  restart: msg({ context: "verb, restarts the turn with the message" })`Restart`,
};

const ACTION_ICON: Record<ActiveTurnComposerAction, string> = {
  queue: "list.number",
  "next-tool": "list.number",
  steer: "arrow.turn.left.up",
  restart: "arrow.clockwise",
};

export const FOLLOW_UP_ACTION_LABEL: Record<ActiveTurnComposerAction, string | Msg> = {
  queue: msg({ context: "verb, send after the current turn" })`Queue`,
  "next-tool": msg({ context: "sends the message after the next tool call" })`After next tool`,
  steer: msg("Steer now"),
  restart: msg("Restart turn"),
};

export const FOLLOW_UP_ACTION_SUBTITLE: Record<ActiveTurnComposerAction, string> = {
  queue: msg("Run after the current turn"),
  "next-tool": msg("Run after the agent's next tool call"),
  steer: msg("Interrupt what the agent is doing"),
  restart: msg("Start the turn over with this message"),
};

export function resolveComposerSendPresentation(
  input: {
    readonly editingQueuedMessage: boolean;
    readonly running: boolean;
    readonly canSteer: boolean;
    readonly followUpBehavior: ActiveTurnComposerAction;
    /** The message waits before it is delivered: offline, or behind the thread's queue. */
    readonly deliveryDeferred: boolean;
  },
  resolve: MessageResolver = mNow,
): ComposerSendPresentation {
  if (input.editingQueuedMessage) {
    return {
      label: resolve(msg("Update queued message")),
      icon: "checkmark",
      action: null,
      alternate: null,
    };
  }
  if (!input.running) {
    return input.deliveryDeferred
      ? {
          label: resolve(ACTION_LABEL.queue),
          icon: "tray.and.arrow.up",
          action: null,
          alternate: null,
        }
      : {
          label: resolve(msg({ context: "verb, sends the message" })`Send`),
          icon: "arrow.up",
          action: null,
          alternate: null,
        };
  }
  const action: ActiveTurnComposerAction = input.canSteer ? input.followUpBehavior : "queue";
  return {
    label: resolve(ACTION_LABEL[action]),
    icon: ACTION_ICON[action],
    action,
    alternate: input.canSteer ? alternateComposerDispatchAction(action) : null,
  };
}
