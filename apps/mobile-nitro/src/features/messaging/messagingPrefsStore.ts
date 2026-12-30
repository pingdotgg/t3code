import { useAtomValue } from "@effect/atom-react";
import {
  MESSAGING_PREFS_FILE,
  createMessagingPrefsStore,
} from "@t3tools/client-runtime/state/team-relay-messaging-prefs";

import { t3Platform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";

let lastWrite: Promise<unknown> = Promise.resolve();

const store = createMessagingPrefsStore(appAtomRegistry, {
  read: () => {
    try {
      return t3Platform().readCacheFileSync(MESSAGING_PREFS_FILE) ?? null;
    } catch {
      return null;
    }
  },
  write: (json) => {
    const write = lastWrite.then(() => t3Platform().writeCacheFile(MESSAGING_PREFS_FILE, json));
    lastWrite = write.catch(() => undefined);
    return write;
  },
});

export const {
  read: readMessagingPrefs,
  setLayout: updatePingLayout,
  setNotifyLevel: updateConversationNotifyLevel,
  toggleMute: flipConversationMute,
  togglePin: flipPinnedConversation,
  toggleSaved: flipSavedMessage,
  clear: clearMessagingPrefs,
} = store;

export function useMessagingPrefs() {
  store.load();
  return useAtomValue(store.atom);
}
