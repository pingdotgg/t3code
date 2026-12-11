import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AssistantCitation } from "@t3tools/contracts";
import { create } from "zustand";
import { randomUUID } from "../lib/utils";

export type Rating = "helpful" | "unhelpful";
type Entry = { id: string; citation: AssistantCitation; rating: Rating; createdAt: number };
type ThreadFeedback = Record<string, readonly Entry[]>;
export const emptyFeedback: readonly Entry[] = [];
// Each mark owns a key so concurrent saves from different tabs cannot overwrite one another.
const prefix = "t3code:passage-feedback:v1:";
function loadEntries(): ThreadFeedback {
  const entries: Entry[] = [];
  if (typeof window !== "undefined") {
    const storage = window.localStorage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(prefix)) continue;
      try {
        const entry: Entry = JSON.parse(storage.getItem(key) ?? "null");
        if (
          entry?.citation?.threadId &&
          entry.citation.environmentId &&
          typeof entry.citation.text === "string" &&
          (entry.rating === "helpful" || entry.rating === "unhelpful") &&
          key === prefix + entry.id
        )
          entries.push(entry);
      } catch {
        continue;
      }
    }
  }
  const byThread: Record<string, Entry[]> = {};
  for (const entry of entries.sort((a, b) => b.createdAt - a.createdAt)) {
    (byThread[scopedThreadKey(entry.citation)] ??= []).push(entry);
  }
  return byThread;
}
export const usePassageFeedbackStore = create<{
  byThread: ThreadFeedback;
  save: (citation: AssistantCitation, rating: Rating) => boolean;
  remove: (citation: AssistantCitation, id: string) => void;
}>()((set) => ({
  byThread: loadEntries(),
  save: (citation, rating) => {
    const entry = { id: randomUUID(), createdAt: Date.now(), citation, rating };
    const key = scopedThreadKey(citation);
    try {
      window.localStorage.setItem(prefix + entry.id, JSON.stringify(entry));
    } catch {
      return false;
    }
    set((state) => ({
      byThread: { ...state.byThread, [key]: [entry, ...(state.byThread[key] ?? [])] },
    }));
    return true;
  },
  remove: (citation, id) => {
    window.localStorage.removeItem(prefix + id);
    const key = scopedThreadKey(citation);
    set((state) => ({
      byThread: {
        ...state.byThread,
        [key]: (state.byThread[key] ?? []).filter((item) => item.id !== id),
      },
    }));
  },
}));
if (typeof window !== "undefined") {
  const sync = (event: StorageEvent) => {
    if (
      event.storageArea === window.localStorage &&
      (event.key === null || event.key.startsWith(prefix))
    )
      usePassageFeedbackStore.setState({ byThread: loadEntries() });
  };
  window.addEventListener("storage", sync);
  import.meta.hot?.dispose(() => window.removeEventListener("storage", sync));
}
