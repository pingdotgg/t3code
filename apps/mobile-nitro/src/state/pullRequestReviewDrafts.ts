import {
  EMPTY_REVIEW_DRAFT,
  pullRequestReviewKey,
  type ReviewDraft,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { useEffect } from "react";

import { m as mNow } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { createPullRequestReviewDraftStore } from "./pullRequestReviewDrafts.logic.ts";
import { appAtomRegistry } from "./registry.ts";

/** apps/mobile's usePullRequestReviewDraft store, kept as a file beside the environment caches. */
const defaultStore = createPullRequestReviewDraftStore(
  () => t3Platform(),
  appAtomRegistry,
  () => mNow(msg("Could not restore review drafts. Reopen this screen to retry.")),
  () => mNow(msg("Drafts are kept in this session, but could not be saved on this device.")),
);

/** The pull request's unsent summary, comment and line comments, saved across launches. */
export function usePullRequestReviewDraft(params: Parameters<typeof pullRequestReviewKey>[0]) {
  useEffect(() => {
    void defaultStore.load();
  }, []);
  const snapshot = useAtomValue(defaultStore.state);
  const key = pullRequestReviewKey(params);
  return {
    draft: snapshot.drafts[key] ?? EMPTY_REVIEW_DRAFT,
    ready: snapshot.ready,
    error: snapshot.error,
    update: (transform: (current: ReviewDraft) => ReviewDraft) =>
      defaultStore.update(key, transform),
    flush: defaultStore.flush,
  };
}
