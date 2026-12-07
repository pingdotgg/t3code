import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  convertAppsWebComposerDrafts,
  convertAppsWebPromptStash,
} from "../../domain/composer/appsWebDrafts.ts";
import { StashEntry, StoredDraft } from "../../domain/composer/composerSchemas.ts";
import { BooleanFlag, storedJson, storedString } from "../../lib/storage.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { DRAFT_SESSION_PREFIX } from "../sidebar/draftSessions.ts";
import { draftContextStorageKey, writeDraftContext } from "./draftContext.ts";
import { DraftPicks } from "./draftPicks.ts";
import { RuntimeModePicks } from "./runtimeModePicks.ts";
import { StickyModel } from "./stickyModel.ts";
import { StickyModelOptions } from "./stickyModelOptions.ts";

/** ComposerApi's key for the draft under a composer key. */
export const draftStorageKey = (key: string) => `t3code.effect.draft.${key}`;
/** reviewComments.ts's key for a composer draft's review comments. */
export const reviewCommentsStorageKey = (key: string) => `t3code.effect.reviewComments:${key}`;
export const PROMPT_STASH_STORAGE_KEY = "t3code.effect.prompt-stash.v1";
/** apps/web's MAX_STASH_ENTRIES. */
export const MAX_STASH_ENTRIES = 100;

const APPS_WEB_COMPOSER_DRAFTS = storedString("t3code:composer-drafts:v1", Schema.String);
const APPS_WEB_PROMPT_STASH = storedString("t3code:prompt-stash:v2", Schema.String);
// Once a browser's apps/web drafts came over, a draft sent or cleared here must not come back
// from apps/web's copy, which this app never changes.
const importedDrafts = storedString("t3code.effect.apps-web-drafts-imported", BooleanFlag);
const importedStash = storedString("t3code.effect.apps-web-stash-imported", BooleanFlag);

const rawAt = (key: string) => storedString(key, Schema.String);
const ReviewComments = Schema.Array(ReviewCommentContext);
const StashEntries = Schema.Array(StashEntry);

/** Writes `write` only where this app has nothing of its own yet. */
const fill = (key: string, write: () => void) => {
  if (Option.isNone(rawAt(key).read())) write();
};

/**
 * apps/web's unsent drafts, new-thread draft sessions, review comments, permission, model and
 * interaction-mode picks and sticky model, carried into this app's keys the first time it reads a draft in this browser.
 * apps/web's own key is left as it is, so going back to apps/web finds its drafts.
 */
export const importAppsWebComposerDrafts = (): void => {
  if (Option.isSome(importedDrafts.read())) return;
  const raw = APPS_WEB_COMPOSER_DRAFTS.read();
  if (Option.isNone(raw)) return;
  const imported = convertAppsWebComposerDrafts(raw.value);
  for (const [key, draft] of imported.drafts) {
    fill(draftStorageKey(key), () => storedJson(draftStorageKey(key), StoredDraft).write(draft));
  }
  for (const [draftId, session] of imported.sessions) {
    const key = `${DRAFT_SESSION_PREFIX}${draftId}`;
    fill(key, () => rawAt(key).write(JSON.stringify(session)));
  }
  for (const [key, context] of imported.contexts) {
    const storageKey = draftContextStorageKey(key);
    fill(storageKey, () => writeDraftContext(key, context));
  }
  for (const [key, comments] of imported.reviewComments) {
    const storageKey = reviewCommentsStorageKey(key);
    fill(storageKey, () => storedJson(storageKey, ReviewComments).write(comments));
  }
  if (Object.keys(imported.runtimeModes).length > 0) {
    RuntimeModePicks.write({ ...imported.runtimeModes, ...RuntimeModePicks.readOr({}) });
  }
  if (Object.keys(imported.picks).length > 0) {
    DraftPicks.write({ ...imported.picks, ...DraftPicks.readOr({}) });
  }
  if (Object.keys(imported.stickyOptions).length > 0) {
    fill(StickyModelOptions.key, () => StickyModelOptions.write(imported.stickyOptions));
  }
  const sticky = imported.stickyModel;
  if (sticky !== null) fill(StickyModel.key, () => StickyModel.write(sticky));
  importedDrafts.write(true);
};

/** apps/web's stashed prompts, carried into this app's stash once, after any of its own. */
export const importAppsWebPromptStash = (): void => {
  if (Option.isSome(importedStash.read())) return;
  const raw = APPS_WEB_PROMPT_STASH.read();
  if (Option.isNone(raw)) return;
  const stash = storedJson(PROMPT_STASH_STORAGE_KEY, StashEntries);
  const own = stash.readOr([]);
  const ids = new Set(own.map((entry) => entry.id));
  const imported = convertAppsWebPromptStash(raw.value).filter((entry) => !ids.has(entry.id));
  if (imported.length > 0) stash.write([...own, ...imported].slice(0, MAX_STASH_ENTRIES));
  importedStash.write(true);
};
