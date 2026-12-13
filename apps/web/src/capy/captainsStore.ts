import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";

/**
 * Captains are long-running lead threads. A Captain keeps the big picture for a project, splits
 * work into small tasks and hands each to a crew thread through T3 Code's own agent tools
 * (delegate_task, t3_thread_launch), then reviews the results. A Captain is an ordinary thread
 * with a name, an avatar and a standing brief, so it runs on any provider and any machine.
 */
export interface CaptainProfile {
  readonly environmentId: string;
  readonly threadId: string;
  /** The draft the Captain starts from, opened until its first message creates the thread. */
  readonly draftId?: string;
  readonly name: string;
  readonly avatar: number;
  readonly createdAt: string;
}

interface CaptainsState {
  /** Keyed by scoped thread key (environment:thread). */
  readonly captains: Readonly<Record<string, CaptainProfile>>;
  readonly promote: (threadKey: string, profile: CaptainProfile) => void;
  readonly rename: (threadKey: string, name: string) => void;
  readonly setAvatar: (threadKey: string, avatar: number) => void;
  readonly dismiss: (threadKey: string) => void;
}

export const useCaptainsStore = create<CaptainsState>()(
  persist(
    (set) => ({
      captains: {},
      promote: (threadKey, profile) =>
        set((state) => ({ captains: { ...state.captains, [threadKey]: profile } })),
      rename: (threadKey, name) =>
        set((state) => {
          const current = state.captains[threadKey];
          return current
            ? { captains: { ...state.captains, [threadKey]: { ...current, name } } }
            : state;
        }),
      setAvatar: (threadKey, avatar) =>
        set((state) => {
          const current = state.captains[threadKey];
          return current
            ? { captains: { ...state.captains, [threadKey]: { ...current, avatar } } }
            : state;
        }),
      dismiss: (threadKey) =>
        set((state) => {
          const { [threadKey]: _removed, ...rest } = state.captains;
          return { captains: rest };
        }),
    }),
    {
      name: "capy:captains:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);

export const CAPTAIN_AVATAR_COLORS: ReadonlyArray<readonly [string, string]> = [
  ["#3f9d5b", "#ffffff"],
  ["#e0a526", "#2b1d02"],
  ["#ec7a2f", "#ffffff"],
  ["#d9578f", "#ffffff"],
  ["#4f73e8", "#ffffff"],
  ["#8b5cf6", "#ffffff"],
  ["#1f9e9a", "#ffffff"],
  ["#d94a42", "#ffffff"],
];

export const CAPTAIN_NAME_SUGGESTIONS = [
  "Miku",
  "Rin",
  "Len",
  "Luka",
  "Kaito",
  "Meiko",
  "Gumi",
  "Ia",
];

/** The standing brief a new Captain's first message starts with. */
export function captainBrief(name: string): string {
  return [
    `You are ${name}, a Captain: the long-running lead agent for this project.`,
    "Keep the big picture. Break work into small, reviewable tasks and hand each one to a crew thread with the T3 Code tools (delegate_task, or t3_thread_launch for a new top-level thread).",
    "Track every crew thread you start, review what comes back, open one pull request per small change, and report progress here in short updates.",
    "",
    "First assignment: ",
  ].join("\n");
}
