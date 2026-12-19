import {
  alternateComposerDispatchAction,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { mSource, msg, type Msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

import type { FollowUpBehavior } from "../../lib/followUpBehavior";

export interface ComposerSendPresentation {
  readonly label: string;
  readonly icon:
    | "arrow.up"
    | "tray.and.arrow.up"
    | "checkmark"
    | "ellipsis"
    | "list.number"
    | "arrow.turn.left.up";
  readonly action: ActiveTurnComposerAction | null;
  readonly alternate: ActiveTurnComposerAction | null;
  readonly offersFollowUpChoice: boolean;
}

const ACTION_LABEL: Record<ActiveTurnComposerAction, string | Msg> = {
  queue: msg({ context: "verb, sends the message after the current turn" })`Queue`,
  steer: msg({ context: "verb, sends the message into the running turn" })`Steer`,
  restart: msg({ context: "verb, restarts the turn with the message" })`Restart`,
};

export function resolveComposerSendPresentation(
  input: {
    readonly editingQueuedMessage: boolean;
    readonly running: boolean;
    readonly canSteer: boolean;
    readonly followUpBehavior: FollowUpBehavior;
    readonly deliveryDeferred: boolean;
    readonly preferSteer?: boolean;
  },
  resolve: MessageResolver = mSource,
): ComposerSendPresentation {
  if (input.editingQueuedMessage) {
    return {
      label: resolve(msg("Update queued message")),
      icon: "checkmark",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    };
  }
  if (!input.running) {
    return {
      label: input.deliveryDeferred
        ? resolve(ACTION_LABEL.queue)
        : resolve(msg({ context: "verb, sends the message" })`Send`),
      icon: input.deliveryDeferred ? "tray.and.arrow.up" : "arrow.up",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    };
  }
  if (input.preferSteer && !input.canSteer) {
    return {
      label: resolve(msg("Choose how to send this message")),
      icon: "ellipsis",
      action: null,
      alternate: "queue",
      offersFollowUpChoice: true,
    };
  }
  const action: ActiveTurnComposerAction = input.canSteer
    ? input.preferSteer
      ? "steer"
      : input.followUpBehavior
    : "queue";
  return {
    label: resolve(ACTION_LABEL[action]),
    icon: action === "steer" ? "arrow.turn.left.up" : "list.number",
    action,
    alternate: input.canSteer ? alternateComposerDispatchAction(action) : null,
    offersFollowUpChoice: input.canSteer,
  };
}
