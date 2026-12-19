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

const RING = "0 0 0 3px color-mix(in srgb, var(--ring) 60%, transparent)";
const NO_RING = "0 0 0 3px transparent";

/** Rings the message for a moment over its own shadow, so the reader sees where the jump landed. */
export function flashBotMessage(element: Element): void {
  const own = element.ownerDocument.defaultView?.getComputedStyle(element).boxShadow ?? "none";
  const under = own === "none" ? "" : `, ${own}`;
  element.animate(
    [
      { boxShadow: `${RING}${under}` },
      { boxShadow: `${RING}${under}`, offset: 0.6 },
      { boxShadow: `${NO_RING}${under}` },
    ],
    { duration: 1800, easing: "ease-out" },
  );
}
