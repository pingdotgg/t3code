import { createContext, type RefObject } from "react";
import { msg } from "gt-react";

export const tvKeys = {
  previous: "[",
  next: "]",
  waiting: "W",
  newThread: "N",
  model: "M",
  prompt: "I",
  answer: "A",
  items: "Tab",
  diff: "D",
};
export type TvAction = keyof typeof tvKeys;
export const tvActions = Object.keys(tvKeys) as TvAction[];
export const tvLabels = {
  previous: msg("Thread: Previous"),
  next: msg("Thread: Next"),
  waiting: msg("Waiting on you"),
  newThread: msg("New thread"),
  model: msg("Model"),
  prompt: msg("Prompt"),
  answer: msg("Asks you"),
  items: msg("On screen"),
  diff: msg("Diff"),
};

export function tvKey(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">,
) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (event.key === "Tab" || /^F([1-9]|1\d|2[0-4])$/.test(event.key)) return event.key;
  const key = event.key.toUpperCase();
  return /^[A-Z0-9[\]]$/.test(key) && !"GHPSUFQK".includes(key) ? key : null;
}

export interface TvChatControls {
  prompt: () => void;
  model: () => void;
  diff: () => void;
  diffOpen: boolean;
}
export const TvControls = createContext<{
  pickModel: string | null;
  setPickModel: (id: string | null) => void;
  chat: RefObject<TvChatControls | null>;
  file: RefObject<((delta: number) => void) | null>;
} | null>(null);

export function focusTvAnswer(root: HTMLElement | null, delta: number) {
  const buttons = Array.from(
    root?.querySelectorAll<HTMLElement>("[data-tv-answer]:not(:disabled)") ?? [],
  ).filter((button) => button.checkVisibility());
  const index = buttons.findIndex((button) => button === document.activeElement);
  const button = buttons[index < 0 ? 0 : (index + delta + buttons.length) % buttons.length];
  if (!button) return false;
  button.focus({ preventScroll: true });
  button.scrollIntoView({ block: "nearest" });
  return true;
}
