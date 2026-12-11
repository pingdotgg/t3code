import { randomUUID } from "../lib/utils";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AssistantCitation } from "@t3tools/contracts";
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { resolveStorage } from "../lib/storage";

export type Rating = "helpful" | "unhelpful";
type Entry = { id: string; citation: AssistantCitation; rating: Rating };
export const emptyFeedback: readonly Entry[] = [];
export const usePassageFeedbackStore = create<{
  byThread: Record<string, readonly Entry[]>;
  save: (citation: AssistantCitation, rating: Rating) => void;
  remove: (citation: AssistantCitation, id: string) => void;
}>()(
  persist(
    (set) => ({
      byThread: {},
      save: (citation, rating) =>
        set((state) => {
          const key = scopedThreadKey(citation);
          return {
            byThread: {
              ...state.byThread,
              [key]: [{ id: randomUUID(), citation, rating }, ...(state.byThread[key] ?? [])],
            },
          };
        }),
      remove: (citation, id) =>
        set((state) => {
          const key = scopedThreadKey(citation);
          return {
            byThread: {
              ...state.byThread,
              [key]: (state.byThread[key] ?? []).filter((item) => item.id !== id),
            },
          };
        }),
    }),
    {
      name: "t3code:passage-feedback:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);
