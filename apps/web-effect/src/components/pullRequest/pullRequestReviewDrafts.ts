import type { PullRequestReviewCommentDraft } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { msg, type M as Messages } from "gt-i18n";

import { storedString } from "../../lib/storage.ts";
import { PendingReviewComment, SavedReviewComment } from "./pullRequestDetailSchema.ts";
import type { PullRequestRefArgs } from "./pullRequestRef.ts";

// apps/web's pullRequestReviewStore, in its key and shape, so both apps keep the same unsent
// review: pending line comments, the comment form's text and the review summary per pull request.
const stored = storedString("t3code:pull-request-review-drafts:v1", Schema.String);

type Rows = Readonly<Record<string, unknown>>;
type ReviewDraftsFile = {
  readonly version?: unknown;
  readonly state: {
    readonly drafts?: Rows;
    readonly commentBodies?: Rows;
    readonly summaries?: Rows;
    /** apps/web's set-aside entries this build could not restore, written back by every save. */
    readonly unrestored?: ReadonlyArray<unknown>;
    readonly [field: string]: unknown;
  };
  readonly [field: string]: unknown;
};
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownOption(Json);
const encodeJson = Schema.encodeSync(Json);
const FIELDS = ["drafts", "commentBodies", "summaries"] as const;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

/**
 * apps/web's readReviewDrafts: the stored value, with what this build cannot read set aside in
 * `state.unrestored` so a save writes it back instead of erasing it.
 */
const loadFile = (): ReviewDraftsFile => {
  const raw = stored.read();
  if (Option.isNone(raw)) return { version: 0, state: {} };
  const value = Option.getOrUndefined(decodeJson(raw.value));
  // Like zustand's own reader, only a numeric version other than apps/web's marks another format.
  const ours = isRecord(value) && (typeof value.version !== "number" || value.version === 0);
  const state = ours ? value.state : undefined;
  if (!ours || !isRecord(state)) return { version: 0, state: { unrestored: [raw.value] } };
  const setAside: Record<string, unknown> = {};
  const fields: Record<string, Rows> = {};
  for (const field of FIELDS) {
    const rows = state[field];
    if (isRecord(rows)) fields[field] = rows;
    else if (rows !== undefined) {
      setAside[field] = rows;
      fields[field] = {};
    }
  }
  const earlier =
    state.unrestored === undefined
      ? []
      : Array.isArray(state.unrestored)
        ? state.unrestored
        : [state.unrestored];
  const unrestored = Object.keys(setAside).length > 0 ? [...earlier, setAside] : earlier;
  return {
    ...value,
    version: 0,
    state: { ...state, ...fields, ...(unrestored.length > 0 ? { unrestored } : {}) },
  };
};

/** What a save replacing `previous` would lose: comments or text this build cannot read. */
const unreadablePart = (record: (typeof FIELDS)[number], previous: unknown): unknown => {
  if (previous === undefined) return undefined;
  if (record !== "drafts") return typeof previous === "string" ? undefined : previous;
  if (!Array.isArray(previous)) return previous;
  const unreadable = previous.filter((entry) => Option.isNone(decodeComment(entry)));
  return unreadable.length > 0 ? unreadable : undefined;
};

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
const update = (record: (typeof FIELDS)[number], key: string, value: unknown): void => {
  const file = readFile();
  const { [key]: replaced, ...rest } = file.state[record] ?? {};
  const unreadable = unreadablePart(record, replaced);
  current = {
    ...file,
    state: {
      ...file.state,
      [record]: value === undefined ? rest : { ...rest, [key]: value },
      ...(unreadable === undefined
        ? {}
        : { unrestored: [...(file.state.unrestored ?? []), { [record]: { [key]: unreadable } }] }),
    },
  };
  stored.write(encodeJson(current));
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
