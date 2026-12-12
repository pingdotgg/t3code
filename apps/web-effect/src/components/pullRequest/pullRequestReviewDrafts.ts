import type { PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Component } from "effect/ui";
import { msg, type M as Messages } from "gt-i18n";

import { storedString } from "../../lib/storage.ts";
import { PendingReviewComment, SavedReviewComment } from "./pullRequestDetailSchema.ts";
import type { PullRequestRefArgs } from "./pullRequestRef.ts";

// apps/web's pullRequestReviewStore, in its key and shape, so both apps keep the same unsent
// review: pending line comments, the comment form's text and the review summary per pull request.
const stored = storedString("t3code:pull-request-review-drafts:v1", Schema.String);

const Rows = Schema.Record(Schema.String, Schema.Unknown);
const ReviewDraftsFile = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.Struct({
      drafts: Schema.optional(Rows),
      commentBodies: Schema.optional(Rows),
      summaries: Schema.optional(Rows),
    }),
    version: Schema.optional(Schema.Number),
  }),
);
type ReviewDraftsFile = typeof ReviewDraftsFile.Type;
const decodeFile = Schema.decodeUnknownOption(ReviewDraftsFile);
const encodeFile = Schema.encodeSync(ReviewDraftsFile);

const decodeComment = Schema.decodeUnknownOption(SavedReviewComment);
const encodeComment = Schema.encodeSync(SavedReviewComment);
const decodeComments = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

/** apps/web's pullRequestReviewKey. */
export const pullRequestReviewKey = (reference: PullRequestRefArgs) =>
  JSON.stringify([
    reference.projectId,
    reference.host.length === 0 ? null : reference.host.toLowerCase(),
    reference.repository.toLowerCase(),
    reference.number,
  ]);

const loadFile = (): ReviewDraftsFile =>
  Option.getOrElse(Option.flatMap(stored.read(), decodeFile), () => ({ state: {}, version: 0 }));

// apps/web's zustand store keeps the drafts in memory and only mirrors them to storage, so a
// draft outlives storage that is missing, blocked or full; another tab's write reloads them.
let current: ReviewDraftsFile | null = null;
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === stored.key || event.key === null) current = null;
  });
}

const readFile = (): ReviewDraftsFile => (current ??= loadFile());

/** Rewrites one record's entry for `key`, leaving every other entry as apps/web wrote it. */
const update = (
  record: "drafts" | "commentBodies" | "summaries",
  key: string,
  value: unknown,
): void => {
  const file = readFile();
  const { [key]: _replaced, ...rest } = file.state[record] ?? {};
  current = {
    ...file,
    state: { ...file.state, [record]: value === undefined ? rest : { ...rest, [key]: value } },
  };
  stored.write(encodeFile(current));
};

const lineOf = (position: PullRequestReviewCommentDraft["position"]) =>
  position.kind === "added"
    ? { line: position.newLine, old: false }
    : position.kind === "deleted"
      ? { line: position.oldLine, old: true }
      : position.side === "left"
        ? { line: position.oldLine, old: true }
        : { line: position.newLine, old: false };

/** PullRequestCodeTab's label for a pending comment apps/web saved, which keeps none. */
const labelOf = (draft: PullRequestReviewCommentDraft, m: Messages) => {
  const name = draft.path.split("/").at(-1) ?? draft.path;
  const end = lineOf(draft.position);
  const start = draft.startPosition === undefined ? null : lineOf(draft.startPosition).line;
  const line = start !== null && start < end.line ? `${start}-${end.line}` : String(end.line);
  return end.old
    ? m(msg`${{ file: name }}, old line ${{ line }}`)
    : m(msg`${{ file: name }}, line ${{ line }}`);
};

/** The pull request's unsent review, as either app saved it. */
export const ReadPullRequestReviewDraft = Command.make(
  "ReadPullRequestReviewDraft",
  { args: { key: Schema.String } },
  ({ key }) =>
    Effect.sync(() => {
      const { state } = readFile();
      const comments = Option.match(decodeComments(state.drafts?.[key]), {
        onNone: () => [],
        onSome: (entries) => entries.flatMap((entry) => Option.toArray(decodeComment(entry))),
      });
      const text = (value: unknown) => (typeof value === "string" ? value : undefined);
      return {
        comments,
        body: text(state.commentBodies?.[key]) ?? null,
        summary: text(state.summaries?.[key]) ?? null,
      };
    }),
);

/** The saved comments as the panel holds them, labelled in the reader's language. */
export const pendingCommentsOf = (
  comments: ReadonlyArray<typeof SavedReviewComment.Type>,
  m: Messages,
): Array<PendingReviewComment> =>
  comments.map(({ id, label, ...draft }) => ({ id, label: label ?? labelOf(draft, m), draft }));

/** Keeps `body`; with `submitted`, drops the kept body only while it is still what was posted. */
export const SavePullRequestCommentDraft = Command.make(
  "SavePullRequestCommentDraft",
  {
    args: {
      key: Schema.String,
      body: Schema.String,
      submitted: Schema.optional(Schema.String),
    },
  },
  ({ key, body, submitted }) =>
    Effect.sync(() => {
      // apps/web's clearCommentBody: edits made while the post was in flight stay.
      if (submitted !== undefined && readFile().state.commentBodies?.[key] !== submitted) {
        return Component.noop;
      }
      update("commentBodies", key, body.length === 0 ? undefined : body);
      return Component.noop;
    }),
);

/** apps/web's setSummary / clearSummary: the review summary, apart from the comment's text. */
export const SavePullRequestReviewSummary = Command.make(
  "SavePullRequestReviewSummary",
  {
    args: {
      key: Schema.String,
      body: Schema.String,
      submitted: Schema.optional(Schema.String),
    },
  },
  ({ key, body, submitted }) =>
    Effect.sync(() => {
      if (submitted !== undefined) {
        if (readFile().state.summaries?.[key] === submitted) update("summaries", key, undefined);
        return Component.noop;
      }
      update("summaries", key, body);
      return Component.noop;
    }),
);

/** apps/web's addComment / removeComment / clear: the review's pending line comments. */
export const SavePendingReviewComments = Command.make(
  "SavePendingReviewComments",
  { args: { key: Schema.String, comments: Schema.Array(PendingReviewComment) } },
  ({ key, comments }) =>
    Effect.sync(() => {
      update(
        "drafts",
        key,
        comments.length === 0
          ? undefined
          : comments.map(({ id, label, draft }) => encodeComment({ ...draft, id, label })),
      );
      return Component.noop;
    }),
);
