import {
  EMPTY_REVIEW_DRAFT,
  ReviewDraftDocument,
  type ReviewDraft,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";

const DRAFTS_FILE = "pull-request-drafts.json";
const SAVE_DELAY_MS = 200;

const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewDraftDocument));

export interface ReviewDraftStorage {
  readCacheFile(path: string): Promise<string | undefined>;
  writeCacheFile(path: string, contents: string): Promise<void>;
}

export function createPullRequestReviewDraftStore(
  getStorage: () => ReviewDraftStorage,
  registry: AtomRegistry.AtomRegistry,
  formatReadError: () => string,
  formatWriteError: () => string,
) {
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
    loading ??= (async () => {
      try {
        const raw = await getStorage().readCacheFile(DRAFTS_FILE);
        const document = raw === undefined ? undefined : decodeDocument(raw);
        if (raw !== undefined && document?._tag !== "Some") {
          throw new Error("Invalid review drafts document");
        }
        const drafts = document?._tag === "Some" ? document.value.drafts : {};
        saved = drafts;
        registry.set(state, { drafts, ready: true, error: null });
      } catch {
        loading = undefined;
        registry.set(state, {
          ...registry.get(state),
          ready: false,
          error: formatReadError(),
        });
      }
    })();
    return loading;
  }

  /** Writes the drafts now, after any earlier write; false when the file could not be written. */
  function flush(): Promise<boolean> {
    clearTimeout(timer);
    timer = undefined;
    writes = writes.then(async () => {
      const current = registry.get(state);
      if (!current.ready) return false;
      if (current.drafts === saved) return true;
      const drafts = Object.fromEntries(
        Object.entries(current.drafts).filter(
          ([, draft]) => draft.summary || draft.comment || draft.comments.length,
        ),
      );
      try {
        await getStorage().writeCacheFile(DRAFTS_FILE, JSON.stringify({ version: 1, drafts }));
        saved = current.drafts;
        if (registry.get(state).error !== null)
          registry.set(state, { ...registry.get(state), error: null });
        return true;
      } catch {
        registry.set(state, {
          ...registry.get(state),
          error: formatWriteError(),
        });
        return false;
      }
    });
    return writes;
  }

  function update(key: string, transform: (current: ReviewDraft) => ReviewDraft) {
    const current = registry.get(state);
    if (!current.ready) return;
    registry.set(state, {
      ...current,
      drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_REVIEW_DRAFT) },
    });
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), SAVE_DELAY_MS);
  }

  return { state, load, flush, update };
}
