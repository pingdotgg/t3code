import { useSidebarModeStore } from "../../sidebarModeStore";

/** Mounted conversation panes by conversation key, and whether each sits in a split pane. */
const mounted = new Map<string, { count: number; split: number }>();
const listeners = new Set<(key: string) => void>();

/** Marks a conversation as shown until the returned function runs. */
export function markMessagingConversationOnScreen(key: string, split: boolean): () => void {
  const entry = mounted.get(key) ?? { count: 0, split: 0 };
  entry.count += 1;
  if (split) entry.split += 1;
  mounted.set(key, entry);
  for (const listener of listeners) listener(key);
  return () => {
    entry.count -= 1;
    if (split) entry.split -= 1;
    if (entry.count === 0) mounted.delete(key);
  };
}

/** Called with a conversation's key each time a pane opens it. */
export function onMessagingConversationShown(listener: (key: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Whether a conversation is in front of the person: its pane is mounted, in a split pane or with
 * the Messaging sidebar showing, in a window that has focus.
 */
export function isMessagingConversationOnScreen(key: string): boolean {
  const entry = mounted.get(key);
  if (entry === undefined) return false;
  if (document.visibilityState !== "visible" || !document.hasFocus()) return false;
  return entry.split > 0 || useSidebarModeStore.getState().mode === "messaging";
}
