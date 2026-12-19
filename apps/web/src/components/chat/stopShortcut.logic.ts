/** The same window as the desktop app's double press to quit. */
export const STOP_DOUBLE_PRESS_MS = 500;

export interface StopRequest {
  /** Defaults to true, as the Stop button does. False lets queued messages start after the stop. */
  readonly holdQueue?: boolean;
}

export interface QueueSendingStop {
  readonly threadKey: string;
  readonly at: number;
}

export type StopShortcutAction = "stop" | "stop-and-send-queue" | "hold-queue";

/**
 * The stop shortcut stops the turn and lets the user's queued messages start. Pressed again
 * within the double press window, it stops fully and holds them, as the Stop button does.
 */
export function resolveStopShortcut(input: {
  readonly threadKey: string;
  readonly now: number;
  readonly hasQueuedMessages: boolean;
  readonly previous: QueueSendingStop | null;
}): StopShortcutAction {
  const { previous } = input;
  if (
    previous !== null &&
    previous.threadKey === input.threadKey &&
    input.now - previous.at <= STOP_DOUBLE_PRESS_MS
  ) {
    return "hold-queue";
  }
  return input.hasQueuedMessages ? "stop-and-send-queue" : "stop";
}
