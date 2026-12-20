import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";
import { DRAFT_SESSION_PREFIX } from "../sidebar/draftSessions.ts";
import { draftStorageKey, reviewCommentsStorageKey } from "./appsWebDraftImport.ts";
import { draftContextStorageKey } from "./draftContext.ts";
import { RuntimeModePicks } from "./runtimeModePicks.ts";

const SessionEnvironment = Schema.Struct({ environmentId: EnvironmentId });

const localStorageKeys = (): ReadonlyArray<string> => {
  try {
    return Array.from(
      { length: window.localStorage.length },
      (_, index) => window.localStorage.key(index) ?? "",
    );
  } catch {
    return [];
  }
};

const remove = (key: string) => {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Blocked storage keeps nothing to remove.
  }
};

/**
 * apps/web's clearComposerDraftsEnvironment: a removed machine's thread drafts, its new-thread
 * draft sessions with their drafts, and what they keep beside them go too.
 */
export const clearComposerDraftsEnvironment = (
  environmentId: EnvironmentId,
): ((draftKey: string) => boolean) => {
  // A thread's composer key is its `threadKey`, `${environmentId}\u0000${threadId}`.
  const threadPrefix = `${environmentId}\u0000`;
  const composerKeys = new Set<string>();
  for (const key of localStorageKeys()) {
    if (key.startsWith(draftStorageKey(threadPrefix))) {
      composerKeys.add(key.slice(draftStorageKey("").length));
    } else if (key.startsWith(reviewCommentsStorageKey(threadPrefix))) {
      composerKeys.add(key.slice(reviewCommentsStorageKey("").length));
    } else if (key.startsWith(draftContextStorageKey(threadPrefix))) {
      composerKeys.add(key.slice(draftContextStorageKey("").length));
    } else if (key.startsWith(DRAFT_SESSION_PREFIX)) {
      const draftId = key.slice(DRAFT_SESSION_PREFIX.length);
      const session = storedJson(key, SessionEnvironment).read();
      if (Option.isSome(session) && session.value.environmentId === environmentId) {
        remove(key);
        composerKeys.add(`draft:${draftId}`);
      }
    }
  }
  for (const key of composerKeys) {
    remove(draftStorageKey(key));
    remove(reviewCommentsStorageKey(key));
    remove(draftContextStorageKey(key));
  }
  const picks = RuntimeModePicks.readOr({});
  const kept = Object.fromEntries(
    Object.entries(picks).filter(([key]) => !key.startsWith(threadPrefix)),
  );
  if (Object.keys(kept).length !== Object.keys(picks).length) RuntimeModePicks.write(kept);
  // Pasted keys never reach storage, so a draft holding only them is matched by its key.
  return (draftKey) => draftKey.startsWith(threadPrefix) || composerKeys.has(draftKey);
};
