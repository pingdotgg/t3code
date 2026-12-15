/** The focused chat's composer state, for app shortcuts that run before the chat sees the key. */
export interface ActiveChatShortcutContext {
  readonly composerFocus: boolean;
  readonly hasQueuedMessage: boolean;
}

type ReadActiveChatShortcutContext = () => ActiveChatShortcutContext;

let registeredReader: ReadActiveChatShortcutContext | null = null;

export function registerActiveChatShortcutContext(read: ReadActiveChatShortcutContext): () => void {
  registeredReader = read;
  return () => {
    if (registeredReader === read) registeredReader = null;
  };
}

export function readActiveChatShortcutContext(): ActiveChatShortcutContext {
  return registeredReader?.() ?? { composerFocus: false, hasQueuedMessage: false };
}
