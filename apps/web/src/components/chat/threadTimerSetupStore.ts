import type { ThreadId } from "@t3tools/contracts";
import { create } from "zustand";

/**
 * Transient UI state for the thread details timer setup panel. Bare `/timer` opens it from the
 * composer, which never shares a parent with the details card.
 */
interface ThreadTimerSetupState {
  readonly openByThreadId: Readonly<Record<string, boolean>>;
  readonly setSetupOpen: (threadId: ThreadId, open: boolean) => void;
}

export const useThreadTimerSetupStore = create<ThreadTimerSetupState>((set) => ({
  openByThreadId: {},
  setSetupOpen: (threadId, open) =>
    set((state) => ({
      openByThreadId: { ...state.openByThreadId, [threadId]: open },
    })),
}));
