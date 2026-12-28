import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

/**
 * A bot's unsent new-conversation message, kept outside the composer so a handoff can read it and
 * a hub that switches to another conversation doesn't drop it. In memory only, like before.
 */
interface BotComposerDraftsState {
  readonly byBot: Readonly<Record<string, string>>;
  readonly setDraft: (environmentId: EnvironmentId, botId: BotId, text: string) => void;
}

export const botComposerDraftKey = (environmentId: EnvironmentId, botId: BotId) =>
  `${environmentId}:${botId}`;

export const useBotComposerDrafts = create<BotComposerDraftsState>()((set) => ({
  byBot: {},
  setDraft: (environmentId, botId, text) =>
    set((state) => ({
      byBot: { ...state.byBot, [botComposerDraftKey(environmentId, botId)]: text },
    })),
}));

export function readBotComposerDraft(environmentId: EnvironmentId, botId: BotId): string {
  return useBotComposerDrafts.getState().byBot[botComposerDraftKey(environmentId, botId)] ?? "";
}
