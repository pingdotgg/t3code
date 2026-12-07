import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { convertAppsWebComposerDrafts } from "../../domain/composer/appsWebDrafts.ts";
import { StoredDraft } from "../../domain/composer/composerSchemas.ts";
import { BooleanFlag, storedJson, storedString } from "../../lib/storage.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { DRAFT_SESSION_PREFIX } from "../sidebar/draftSessions.ts";
import { RuntimeModePicks } from "./runtimeModePicks.ts";
import { StickyModel } from "./stickyModel.ts";

/** ComposerApi's key for the draft under a composer key. */
export const draftStorageKey = (key: string) => `t3code.effect.draft.${key}`;
/** reviewComments.ts's key for a composer draft's review comments. */
export const reviewCommentsStorageKey = (key: string) => `t3code.effect.reviewComments:${key}`;

const APPS_WEB_COMPOSER_DRAFTS = storedString("t3code:composer-drafts:v1", Schema.String);
// Once a browser's apps/web drafts came over, a draft sent or cleared here must not come back
// from apps/web's copy, which this app never changes.
const importedDrafts = storedString("t3code.effect.apps-web-drafts-imported", BooleanFlag);

const rawAt = (key: string) => storedString(key, Schema.String);
const ReviewComments = Schema.Array(ReviewCommentContext);

/** Writes `write` only where this app has nothing of its own yet. */
const fill = (key: string, write: () => void) => {
  if (Option.isNone(rawAt(key).read())) write();
};

/**
 * apps/web's unsent drafts, new-thread draft sessions, review comments, permission picks and
 * sticky model, carried into this app's keys the first time it reads a draft in this browser.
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
  for (const [key, comments] of imported.reviewComments) {
    const storageKey = reviewCommentsStorageKey(key);
    fill(storageKey, () => storedJson(storageKey, ReviewComments).write(comments));
  }
  if (Object.keys(imported.runtimeModes).length > 0) {
    RuntimeModePicks.write({ ...imported.runtimeModes, ...RuntimeModePicks.readOr({}) });
  }
  const sticky = imported.stickyModel;
  if (sticky !== null) fill(StickyModel.key, () => StickyModel.write(sticky));
  importedDrafts.write(true);
};
