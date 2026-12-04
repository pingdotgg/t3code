import {
  alternateComposerDispatchAction,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { msg, type Msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

import type { FollowUpBehavior } from "../../lib/followUpBehavior";

export interface ComposerSendPresentation {
  readonly label: string;
  readonly icon:
    | "arrow.up"
    | "tray.and.arrow.up"
    | "checkmark"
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
    readonly showActiveTurnDispatchChrome?: boolean;
  },
  resolve: MessageResolver = m,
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
    const showDeferred = input.deliveryDeferred && input.showActiveTurnDispatchChrome !== false;
    return {
      label: showDeferred
        ? resolve(ACTION_LABEL.queue)
        : resolve(msg({ context: "verb, sends the message" })`Send`),
      icon: showDeferred ? "tray.and.arrow.up" : "arrow.up",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    };
  }
  const action: ActiveTurnComposerAction = input.canSteer ? input.followUpBehavior : "queue";
  if (input.showActiveTurnDispatchChrome === false) {
    return {
      label: resolve(msg({ context: "verb, sends the message" })`Send`),
      icon: "arrow.up",
      action,
      alternate: null,
      offersFollowUpChoice: false,
    };
  }
  const alternate = alternateComposerDispatchAction(action);
  return {
    label: resolve(ACTION_LABEL[action]),
    icon: action === "steer" ? "arrow.turn.left.up" : "list.number",
    action,
    alternate: input.canSteer ? alternate : null,
    offersFollowUpChoice: input.canSteer,
  };
}
