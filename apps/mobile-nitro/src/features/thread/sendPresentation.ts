import {
  type ActiveTurnComposerAction,
  alternateComposerDispatchAction,
} from "@t3tools/client-runtime/state/composer-dispatch";

/** apps/mobile's composerSendPresentation: what Send does, with the menu's other choice. */
export interface ComposerSendPresentation {
  readonly label: string;
  readonly icon: string;
  readonly action: ActiveTurnComposerAction | null;
  readonly alternate: ActiveTurnComposerAction | null;
}

const ACTION_LABEL: Record<ActiveTurnComposerAction, string> = {
  queue: "Queue",
  steer: "Steer",
  restart: "Restart",
};

export const FOLLOW_UP_ACTION_LABEL: Record<ActiveTurnComposerAction, string> = {
  queue: "Queue",
  steer: "Steer now",
  restart: "Restart turn",
};

export const FOLLOW_UP_ACTION_SUBTITLE: Record<ActiveTurnComposerAction, string> = {
  queue: "Run after the current turn",
  steer: "Interrupt what the agent is doing",
  restart: "Start the turn over with this message",
};

export function resolveComposerSendPresentation(input: {
  readonly editingQueuedMessage: boolean;
  readonly running: boolean;
  readonly canSteer: boolean;
  readonly followUpBehavior: ActiveTurnComposerAction;
}): ComposerSendPresentation {
  if (input.editingQueuedMessage) {
    return { label: "Update queued message", icon: "checkmark", action: null, alternate: null };
  }
  if (!input.running) {
    return { label: "Send", icon: "arrow.up", action: null, alternate: null };
  }
  const action: ActiveTurnComposerAction = input.canSteer ? input.followUpBehavior : "queue";
  return {
    label: ACTION_LABEL[action],
    icon: action === "steer" ? "arrow.turn.left.up" : "list.number",
    action,
    alternate: input.canSteer ? alternateComposerDispatchAction(action) : null,
  };
}
