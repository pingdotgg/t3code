import {
  decodeReviewDrafts,
  EMPTY_REVIEW_DRAFT,
  mergeRestoredReviewDrafts,
  pullRequestReviewKey,
  type ReviewDraft,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect } from "react";

import { m as mNow } from "../i18n/messages.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";

/** apps/mobile's usePullRequestReviewDraft store, kept as a documents file. */
const DRAFTS_FILE = "pull-request-drafts.json";
const SAVE_DELAY_MS = 200;

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ReviewDraft>>;
  readonly ready: boolean;
  readonly error: string | null;
}>({ drafts: {}, ready: false, error: null }).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:pull-request-review-drafts"),
);

let loading: Promise<void> | undefined;
let writes: Promise<boolean> = Promise.resolve(true);
let timer: ReturnType<typeof setTimeout> | undefined;
let saved: Readonly<Record<string, ReviewDraft>> | undefined;

function load() {
  loading ??= readDocumentFileMovedFromCache(t3Platform(), DRAFTS_FILE)
    .then((raw) => {
      saved = decodeReviewDrafts(raw);
      const typed = appAtomRegistry.get(state).drafts;
      const drafts = mergeRestoredReviewDrafts(saved, typed);
      appAtomRegistry.set(state, { drafts, ready: true, error: null });
      // Saves text typed during a slow load; without any there is nothing to write.
      void flush();
    })
    .catch(() => {
      loading = undefined;
      appAtomRegistry.set(state, {
        ...appAtomRegistry.get(state),
        error: mNow(msg("Could not restore review drafts. Reopen this screen to retry.")),
      });
    });
  return loading;
}

/** Writes the drafts now, after any earlier write; false when the file could not be written. */
function flush(): Promise<boolean> {
  clearTimeout(timer);
  timer = undefined;
  writes = writes.then(async () => {
    const current = appAtomRegistry.get(state);
    if (!current.ready) return false;
    if (current.drafts === saved) return true;
    const drafts = Object.fromEntries(
      Object.entries(current.drafts).filter(
        ([, draft]) => draft.summary || draft.comment || draft.comments.length,
      ),
    );
    try {
      await t3Platform().writeDocumentFile(DRAFTS_FILE, JSON.stringify({ version: 1, drafts }));
      saved = current.drafts;
      if (appAtomRegistry.get(state).error !== null)
        appAtomRegistry.set(state, { ...appAtomRegistry.get(state), error: null });
      return true;
    } catch {
      appAtomRegistry.set(state, {
        ...appAtomRegistry.get(state),
        error: mNow(msg("Drafts are kept in this session, but could not be saved on this device.")),
      });
      return false;
    }
  });
  return writes;
}

/** The pull request's unsent review, or with a discussion its reply, saved across launches. */
export function usePullRequestReviewDraft(
  params: Parameters<typeof pullRequestReviewKey>[0],
  discussionId?: string,
) {
  // Retry the file read on reopen, never on the render that reports a failed read.
  useEffect(() => {
    void load();
    // The system can suspend the app before a debounced save runs.
    return onAppStateChange((phase) => {
      if (phase !== "active") void flush();
    });
  }, []);
  const key = pullRequestReviewKey(params, discussionId);
  // Typing in one draft must not redraw the screens that show another.
  const draft = useAtomValue(state, (current) => current.drafts[key] ?? EMPTY_REVIEW_DRAFT);
  const ready = useAtomValue(state, (current) => current.ready);
  const error = useAtomValue(state, (current) => current.error);
  const update = (transform: (current: ReviewDraft) => ReviewDraft) => {
    const current = appAtomRegistry.get(state);
    appAtomRegistry.set(state, {
      ...current,
      drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_REVIEW_DRAFT) },
    });
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), SAVE_DELAY_MS);
  };
  return { draft, ready, error, update, flush };
}
