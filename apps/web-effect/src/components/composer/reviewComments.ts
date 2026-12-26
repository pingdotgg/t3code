import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiAtom from "effect/ui/UiAtom";

import {
  draftEntryOf,
  entryWithReviewComments,
  readDraftsState,
  reviewCommentsOfEntry,
  updateDraftEntry,
} from "./composerDraftFile.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { PullRequestHandoff } from "../pullRequest/pullRequestHandoff.ts";

const ReviewComments = Schema.Array(ReviewCommentContext);

// apps/web's composer draft `reviewComments`, in the saved draft next to the text that cites
// them, so they outlive a panel remount and a reload.
const reviewCommentsAtom = Atom.family((key: string) =>
  Atom.writable(
    (): ReadonlyArray<ReviewCommentContext> =>
      reviewCommentsOfEntry(draftEntryOf(readDraftsState(), key)),
    (ctx, comments: ReadonlyArray<ReviewCommentContext>) => {
      updateDraftEntry(key, (entry) => entryWithReviewComments(entry, comments));
      ctx.setSelf(comments);
    },
  ).pipe(Atom.keepAlive),
);

/**
 * The review comments a composer draft holds, read by the diff and file panels to draw them under
 * their lines. Only the composer writes it: it also owns the references its text carries.
 */
export const DraftReviewComments = UiAtom.family(reviewCommentsAtom, {
  name: "DraftReviewComments",
  schema: ReviewComments,
});

export const hasReviewComments = (registry: AtomRegistry.AtomRegistry, key: string) =>
  registry.get(reviewCommentsAtom(key)).length > 0;

/** A moved thread's comments go to the draft it continues as, unless that draft holds its own. */
export const moveReviewComments = (
  registry: AtomRegistry.AtomRegistry,
  from: string,
  to: string,
) => {
  const comments = registry.get(reviewCommentsAtom(from));
  if (comments.length === 0 || hasReviewComments(registry, to)) return;
  registry.set(reviewCommentsAtom(to), comments);
  registry.set(reviewCommentsAtom(from), []);
};

/** The composer storage key of a thread's draft, which panels on the thread read comments by. */
export const threadReviewCommentsKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  threadKey({ environmentId, threadId });

/** What a panel asks of the composer that owns a draft's comments. */
export type ReviewCommentDelivery =
  | { readonly _tag: "Add"; readonly comment: ReviewCommentContext }
  | { readonly _tag: "Remove"; readonly id: string }
  | { readonly _tag: "Relocate"; readonly comments: ReadonlyArray<ReviewCommentContext> }
  | { readonly _tag: "Handoff"; readonly handoff: PullRequestHandoff };

/** Deliveries to the newest composer listening on a draft key, as PreviewComposerInbox's. */
const make = () => {
  const takers = new Map<string, Array<(delivery: ReviewCommentDelivery) => void>>();
  return {
    deliver: (key: string, delivery: ReviewCommentDelivery) =>
      Effect.sync(() => {
        const take = takers.get(key)?.at(-1);
        take?.(delivery);
        return take !== undefined;
      }),
    receive: (key: string) =>
      Stream.callback<ReviewCommentDelivery>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const take = (delivery: ReviewCommentDelivery) => Queue.offerUnsafe(queue, delivery);
            takers.set(key, [...(takers.get(key) ?? []), take]);
            return take;
          }),
          (take) =>
            Effect.sync(() => {
              const remaining = (takers.get(key) ?? []).filter((entry) => entry !== take);
              if (remaining.length === 0) takers.delete(key);
              else takers.set(key, remaining);
            }),
        ),
      ),
  };
};

/** One per window, so nothing provides it. */
export class ReviewCommentInbox extends Context.Reference<ReturnType<typeof make>>(
  "@t3tools/web-effect/components/composer/ReviewCommentInbox",
  { defaultValue: make },
) {}

/** apps/web's addReviewComment: the draft keeps the comment and its text cites it. */
export const AddReviewComment = Command.make(
  "t3/composer/AddReviewComment",
  { args: { key: Schema.String, comment: ReviewCommentContext } },
  ({ key, comment }) =>
    Effect.gen(function* () {
      const inbox = yield* ReviewCommentInbox;
      yield* inbox.deliver(key, { _tag: "Add", comment });
      return Component.noop;
    }),
);

/** apps/web's removeReviewComment: the comment and its reference leave the draft. */
export const RemoveReviewComment = Command.make(
  "t3/composer/RemoveReviewComment",
  { args: { key: Schema.String, id: Schema.String } },
  ({ key, id }) =>
    Effect.gen(function* () {
      const inbox = yield* ReviewCommentInbox;
      yield* inbox.deliver(key, { _tag: "Remove", id });
      return Component.noop;
    }),
);

/** Queued comments a refreshed diff moved onto the lines they quote; their chips follow. */
export const RelocateReviewComments = Command.make(
  "t3/composer/RelocateReviewComments",
  { args: { key: Schema.String, comments: Schema.Array(ReviewCommentContext) } },
  ({ key, comments }) =>
    Effect.gen(function* () {
      const inbox = yield* ReviewCommentInbox;
      yield* inbox.deliver(key, { _tag: "Relocate", comments });
      return Component.noop;
    }),
);

/** apps/web's writeHandoffToComposer: the prompt and its chips join the draft already there. */
export const AddHandoff = Command.make(
  "t3/composer/AddHandoff",
  { args: { key: Schema.String, handoff: PullRequestHandoff } },
  ({ key, handoff }) =>
    Effect.gen(function* () {
      const inbox = yield* ReviewCommentInbox;
      yield* inbox.deliver(key, { _tag: "Handoff", handoff });
      return Component.noop;
    }),
);
