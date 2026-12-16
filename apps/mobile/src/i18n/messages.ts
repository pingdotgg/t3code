import { getMessages } from "gt-i18n/internal";
import type { M, Msg } from "gt-react-native";

export type MessageResolver = M;

/** Resolve headless notifications without changing the foreground language. */
export function loadMessageResolver(locale: string): Promise<MessageResolver> {
  return getMessages({ locale });
}

export const keepMarked = ((message: string | Msg) => message) as MessageResolver;
