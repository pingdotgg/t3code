import {
  resolveComposerDispatchMode,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { isBotThreadId, type ThreadId } from "@t3tools/contracts";
import { mSource, msg, type Msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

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

export function resolveComposerSendDispatchMode(input: {
  readonly threadId: ThreadId;
  readonly running: boolean;
  readonly canSteer: boolean;
  readonly setupRunning: boolean;
  readonly followUpBehavior: FollowUpBehavior;
  /** An approval redirect must steer the waiting turn instead of queueing behind it. */
  readonly redirectsApproval: boolean;
  readonly override: ActiveTurnComposerAction | undefined;
}): ActiveTurnComposerAction | null {
  const activeTurnDefault = input.redirectsApproval ? "steer" : input.followUpBehavior;
  const action = resolveComposerDispatchMode({
    running: (input.running || input.setupRunning) && input.canSteer,
    alternateModifier: input.override !== undefined && input.override !== activeTurnDefault,
    activeTurnDefault,
    alwaysSteer: isBotThreadId(input.threadId),
  });
  if (input.setupRunning && action !== "steer") return "queue";
  return action === "auto" ? null : action;
}

export function resolveComposerSendPresentation(
  input: {
    readonly threadId: ThreadId;
    readonly editingQueuedMessage: boolean;
    readonly running: boolean;
    readonly canSteer: boolean;
    readonly followUpBehavior: FollowUpBehavior;
    readonly deliveryDeferred: boolean;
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
  const actionFor = (alternateModifier: boolean) =>
    resolveComposerDispatchMode({
      running: true,
      alternateModifier,
      activeTurnDefault: input.followUpBehavior,
      canSteer: input.canSteer,
      alwaysSteer: isBotThreadId(input.threadId),
    }) as ActiveTurnComposerAction;
  const action = actionFor(false);
  const alternate = actionFor(true);
  const offersFollowUpChoice = alternate !== action;
  return {
    label: resolve(ACTION_LABEL[action]),
    icon: action === "steer" ? "arrow.turn.left.up" : "list.number",
    action,
    alternate: offersFollowUpChoice ? alternate : null,
    offersFollowUpChoice,
  };
}
