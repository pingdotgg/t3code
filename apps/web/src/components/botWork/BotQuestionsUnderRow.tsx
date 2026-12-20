import { createContext, use, type ReactNode } from "react";

/** Draws the bot's questions under the message of a turn item; only the bot's timeline sets it. */
export const BotQuestionsUnderRowContext = createContext<((itemId: string) => ReactNode) | null>(
  null,
);

/** The bot's questions under the timeline row that shows the turn item `itemId`. */
export function BotQuestionsUnderRow({ itemId }: { readonly itemId: string | undefined }) {
  const render = use(BotQuestionsUnderRowContext);
  return render === null || itemId === undefined ? null : render(itemId);
}
