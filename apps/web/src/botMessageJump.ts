import { create } from "zustand";

/** A bot message the bot's conversation scrolls to and rings, asked for by its Questions tab. */
export interface BotMessageJump {
  readonly threadKey: string;
  /** The turn item the messages-only view keys the message's bubble by. */
  readonly itemId: string;
  /** The id the timeline keys the message by: its message id, or a sent message's item id. */
  readonly sourceId: string;
}

export const useBotMessageJumpStore = create<{ readonly jump: BotMessageJump | null }>(() => ({
  jump: null,
}));

export function jumpToBotMessage(jump: BotMessageJump): void {
  useBotMessageJumpStore.setState({ jump });
}

export function finishBotMessageJump(jump: BotMessageJump): void {
  if (useBotMessageJumpStore.getState().jump === jump)
    useBotMessageJumpStore.setState({ jump: null });
}

const RING = "color-mix(in srgb, var(--ring) 70%, transparent)";

/** Rings the message for a moment, so the reader sees where the jump landed. */
export function flashBotMessage(element: Element): void {
  // A bubble keeps its own corners; a timeline message has none, so the ring gets some.
  const square =
    element.ownerDocument.defaultView?.getComputedStyle(element).borderTopLeftRadius === "0px";
  const ring = (color: string) => ({
    outline: `2px solid ${color}`,
    outlineOffset: "4px",
    ...(square ? { borderRadius: "6px" } : {}),
  });
  element.animate([ring(RING), { ...ring(RING), offset: 0.6 }, ring("transparent")], {
    duration: 1800,
    easing: "ease-out",
  });
}
