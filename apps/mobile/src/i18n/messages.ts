import { mSource, type M } from "gt-react-native";

export type MessageResolver = M;

let currentMessages: M | undefined;

/** `I18nProvider` hands over GT's resolver in the commit that shows its language. */
export function setCurrentMessages(resolve: M | undefined): void {
  currentMessages = resolve;
}

/**
 * Resolves a `msg()` message in the language on screen, at call time. For code outside React
 * (alerts, stores, notifications). Components use `useMessages()` so they re-render on a switch.
 * English when no I18nProvider is mounted, which is also all a unit test without one gets.
 */
export const m = ((message, values) => (currentMessages ?? mSource)(message, values)) as M;
