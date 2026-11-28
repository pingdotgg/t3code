import type { WorkMode } from "@t3tools/contracts";
import { createContext, use } from "react";

/** ChatView's fork state for the composer and right panel it renders. */
export interface TandemChatState {
  readonly workMode: WorkMode;
  readonly onWorkModeChange: (mode: WorkMode) => void;
  /** Null outside a chat view, where the right panel offers no board. */
  readonly onAddBoard: (() => void) | null;
  readonly boardAvailable: boolean;
}

export const TandemChatContext = createContext<TandemChatState>({
  workMode: "build",
  onWorkModeChange: () => {},
  onAddBoard: null,
  boardAvailable: false,
});

export function useTandemChat(): TandemChatState {
  return use(TandemChatContext);
}
