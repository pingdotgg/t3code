import {
  formatRelativeTimeLabel,
  msUntilRelativeTimeChange,
} from "@t3tools/client-runtime/relative-time";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Query from "effect/ui/Query";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { issueEventSentence, issueWriteAccess } from "@t3tools/client-runtime/issue-presentation";
import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import {
  issueAssigneeSearchView,
  issueAssigneeSelection,
  issueAssigneesAfterPicks,
  matchingIssueLabels,
} from "@t3tools/client-runtime/issue-selection";
import {
  IssueAssigneeCandidate,
  IssueCandidates,
  IssueComment,
  IssueCommentAudience,
  IssueDetail,
  IssueListEntry,
  IssueReactionContent,
  type IssueEvent,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, plural, part } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { ThreadTagFilter } from "../../lib/ThreadTagFilter.ts";
import { type TagFilter, tagFilterShowsLinked } from "../../model.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { CopyReference, issueCopyTarget } from "../../lib/copyReference.ts";
import { WordsMarkdown } from "../../lib/wordsMarkdown.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { GetIssue, IssueDetailTag } from "./issueQueries.ts";
import type * as View from "effect/ui/View";
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleDot,
  ExternalLink,
  MessageSquare,
  Pencil,
  RefreshCw,
  Link2,
  Tag,
  UserPlus,
  Users,
  X,
} from "lucide";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Empty,
  Input,
  LinkButton,
  LucideIcon,
  Menu,
  PlainButton,
  Popover,
  SegmentedControl,
  Spinner,
  Textarea,
  Tooltip,
  type LucideIconNode,
} from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import {
  ActorLabel,
  CopyToClipboard,
  IssueStateGlyph,
  LabelChip,
  META_LINE_CLASS,
  MetaDot,
  MUTED,
  providerPresentation,
  PullRequestStateGlyph,
  ReactionBar,
} from "../pullRequest/presentation.ts";
import { IssueDetailGhost } from "./IssueDetailGhost.ts";
import { ThreadLinkPickerDialog } from "./ThreadLinkPicker.ts";
import { IssueRefArgs, issueRefKey, toIssueRef, toIssueScopeRef } from "./issueRef.ts";
import { commentDraftKey, commentDrafts } from "./issueCommentDrafts.ts";
import { assigneeSearchQuery, SearchIssueAssignees } from "./issueList.ts";
import { workflowRunsAboutIssue } from "@t3tools/client-runtime/workflows";
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout.ts";

import { readableFailure } from "../pullRequest/quickActions.ts";
import { MarkdownMentionScope } from "../../lib/markdown/mentionScope.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

const BODY_SUBJECT = "__body__";

// Closing an editor gives focus back to its Edit button, as apps/web's.
const EditTitleButton = Html.ref("IssueEditTitle", "button");
const EditDescriptionButton = Html.ref("IssueEditDescription", "button");
const focusEditButton = (ref: typeof EditTitleButton) =>
  HtmlCommand.focus(ref, () => Component.noop, { preventScroll: true });
// apps/web: Write goes back to the draft's own field, its selection and undo kept.
const DescriptionDraft = Html.ref("IssueDescriptionDraft", "textarea");

/**
 * After a title save, Edit title takes focus back unless the user moved it on: the disabled field
 * dropped it to the page while saving.
 */
export const RefocusEditTitle = Mount.make(
  "IssueRefocusEditTitle",
  { args: {} },
  (button: HTMLButtonElement) =>
    Effect.sync(() => {
      const active = button.ownerDocument.activeElement;
      if (active === null || active === button.ownerDocument.body) {
        button.focus({ preventScroll: true });
      }
    }).pipe(Effect.as(Component.noop)),
);

// apps/web's IssueCommentComposer: the form holds focus while the box is disabled for a post.
const CommentForm = Html.ref("IssueCommentForm", "form");

/** Once a post settles, focus the form kept goes back to the comment box. */
const RefocusCommentBox = Mount.make(
  "IssueRefocusCommentBox",
  { args: { posting: Schema.Boolean } },
  (box: HTMLTextAreaElement, _args, changes) =>
    Stream.runForEach(changes, ({ posting }) =>
      Effect.sync(() => {
        if (posting || box.form === null || box.ownerDocument.activeElement !== box.form) return;
        box.focus({ preventScroll: true });
      }),
    ).pipe(Effect.as(Component.noop)),
);

export const IssueDetailPanelProps = Schema.Struct({
  reference: IssueRefArgs,
  theme: Schema.Literals(["dark", "light"]),
  /** The list row, which the panel shows while its detail loads. */
  seed: Schema.optional(Schema.NullOr(IssueListEntry)),
  /** The link this issue was opened from, which a failed load offers on the tracker. */
  url: Schema.optional(Schema.String),
  /** Counts the right panel's Cmd+Shift+C presses for this tab, which copy the issue's link. */
  copyRequest: Schema.optional(Schema.Number),
});
export type IssueDetailPanelProps = typeof IssueDetailPanelProps.Type;

/** apps/web's IssueCommentDraft: the unsent comment and who it is for. */
const IssueCommentDraft = Schema.Struct({ body: Schema.String, audience: IssueCommentAudience });
type IssueCommentDraft = typeof IssueCommentDraft.Type;

const draftKeyOf = (reference: IssueRefArgs) =>
  commentDraftKey(reference.environmentId, issueRefKey(reference));

export const ReadIssueCommentDraft = Command.make(
  "ReadIssueCommentDraft",
  { args: { key: Schema.String } },
  ({ key }): Effect.Effect<IssueCommentDraft | null> =>
    Effect.sync(() => commentDrafts.get(key) ?? null),
);

export const SaveIssueCommentDraft = Command.make(
  "SaveIssueCommentDraft",
  { args: { key: Schema.String, draft: Schema.NullOr(IssueCommentDraft) } },
  ({ key, draft }) =>
    Effect.sync(() => {
      if (draft === null || (draft.body === "" && draft.audience === "internal"))
        commentDrafts.delete(key);
      else commentDrafts.set(key, draft);
      return Component.noop;
    }),
);

export const IssueWrite = UiSchema.TaggedEnum({
  SetState: { state: Schema.String },
  Comment: { body: Schema.String, audience: Schema.optional(IssueCommentAudience) },
  Reaction: {
    subjectId: Schema.NullOr(Schema.String),
    content: IssueReactionContent,
    reacted: Schema.Boolean,
  },
  Update: {
    title: Schema.NullOr(Schema.String),
    body: Schema.NullOr(Schema.String),
    labels: Schema.NullOr(Schema.Array(Schema.String)),
    assignees: Schema.NullOr(Schema.Array(Schema.String)),
  },
});
type IssueWrite = typeof IssueWrite.Type;

const LinkedThreads = Schema.Array(SourceControlApi.LinkedIssueThread);

/** apps/web's IssueThreadLinks picker, while it is open. */
const ThreadPicker = Schema.Struct({ linking: Schema.Boolean });

/** Comments read before the issue's first page, for the page whose older cursor is `from`. */
const OlderComments = Schema.Struct({
  from: Schema.NullOr(Schema.String),
  comments: Schema.Array(IssueComment),
  cursor: Schema.NullOr(Schema.String),
});
type OlderComments = typeof OlderComments.Type;

export const IssueDetailPanelModel = Schema.Struct({
  /** The host the loaded issue names, for a link that left its host out ("" until it loads). */
  detailHost: Schema.String,
  threadPicker: Schema.NullOr(ThreadPicker),
  older: Schema.NullOr(OlderComments),
  loadingOlder: Schema.Boolean,
  notice: Schema.NullOr(Schema.String),
  writeError: Schema.NullOr(Schema.String),
  pending: Schema.NullOr(Schema.String),
  editingTitle: Schema.NullOr(Schema.String),
  /** A title save just closed the editor, so Edit title takes focus back as it mounts. */
  titleSaved: Schema.Boolean,
  /** The title editor was reopened while a title save ran, so that save leaves it open. */
  titleReopened: Schema.Boolean,
  editingBody: Schema.NullOr(Schema.String),
  /** The description editor shows the draft rendered, as apps/web's Write/Preview toggle. */
  previewingBody: Schema.Boolean,
  commentDraft: Schema.String,
  /** apps/web's comment audience, where the issue keeps internal notes apart (`commentAudiences`). */
  audience: IssueCommentAudience,
  audienceMenuOpen: Schema.Boolean,
  picker: Schema.NullOr(Schema.Literals(["labels", "assignees"])),
  pickerQuery: Schema.String,
  pickerError: Schema.NullOr(Schema.String),
  candidates: Schema.NullOr(IssueCandidates),
  reactionPickerFor: Schema.NullOr(Schema.String),
  stateMenuOpen: Schema.Boolean,
  collapsedSections: Schema.Array(Schema.String),
  /** When an age label last changed (0 until it first does); the view also reads AppClock. */
  nowMs: Schema.Number,
});
export type IssueDetailPanelModel = typeof IssueDetailPanelModel.Type;

export const IssueDetailPanelMessage = UiSchema.TaggedEnum({
  ReceivedIssue: { detail: IssueDetail },
  RequestedCopyReference: {},
  SucceededLoadOlderComments: {
    comments: Schema.Array(IssueComment),
    nextCursor: Schema.NullOr(Schema.String),
  },
  FailedLoadOlderComments: { message: Schema.String },
  SucceededWriteIssue: { write: IssueWrite },
  FailedWriteIssue: { write: IssueWrite, message: Schema.String },
  SucceededLoadCandidates: { candidates: IssueCandidates },
  FailedLoadCandidates: { message: Schema.String },
  PressedRefresh: {},
  PressedRetry: {},
  Ticked: { nowMs: Schema.Number },
  PressedLoadOlder: {},
  DismissedNotice: {},
  SelectedIssueState: { state: Schema.String },
  PressedLinkToThread: {},
  ClosedThreadPicker: {},
  PickedThread: { threadId: ThreadId },
  SucceededLinkThread: {},
  FailedLinkThread: { message: Schema.String },
  PressedEditTitle: {},
  UpdatedTitleDraft: { value: Schema.String },
  PressedSaveTitle: {},
  PressedCancelTitle: {},
  PressedEditBody: {},
  UpdatedBodyDraft: { value: Schema.String },
  ChangedBodyMode: { preview: Schema.Boolean },
  PressedSaveBody: {},
  PressedCancelBody: {},
  UpdatedCommentDraft: { value: Schema.String },
  RestoredCommentDraft: { draft: Schema.NullOr(IssueCommentDraft) },
  PickedAudience: { audience: Schema.String },
  ToggledAudienceMenu: { open: Schema.Boolean },
  PressedSubmitComment: {},
  PressedOpenPicker: { picker: Schema.Literals(["labels", "assignees"]) },
  ClosedPicker: {},
  PressedLinkedThreads: {},
  UpdatedPickerQuery: { value: Schema.String },
  PressedToggleLabel: { name: Schema.String },
  PressedToggleAssignee: { candidate: IssueAssigneeCandidate },
  ToggledReactionPicker: { subject: Schema.String },
  PressedToggleReaction: {
    subject: Schema.String,
    content: IssueReactionContent,
    reacted: Schema.Boolean,
  },
  PressedCopy: { text: Schema.String, label: Schema.String },
  SucceededCopy: { label: Schema.String, copied: Schema.Boolean },
  RequestedOpenStateMenu: {},
  RequestedCloseStateMenu: {},
  ToggledSection: { id: Schema.String },
});
export type IssueDetailPanelMessage = typeof IssueDetailPanelMessage.Type;

/** The threads the palette lists for the issue, as apps/web hands them over. */
export const PaletteLinkedThreads = Schema.Array(
  Schema.Struct({ thread: ScopedThreadRef, title: Schema.String, archived: Schema.Boolean }),
);

export const IssueDetailPanelEvents = UiSchema.TaggedEnum({
  RequestedOpenThread: { thread: ScopedThreadRef },
  /** apps/web opens the command palette on the issue's URL to list the threads that link it. */
  RequestedOpenCommandPalette: { query: Schema.String, linkedThreads: PaletteLinkedThreads },
  Changed: {
    stateName: Schema.String,
    stateCategory: Schema.Literals(["open", "closed"]),
    title: Schema.String,
    commentCount: Schema.Number,
    url: Schema.NullOr(Schema.String),
  },
});
export type IssueDetailPanelEvents = typeof IssueDetailPanelEvents.Type;

/** The T3 threads that link the issue, read each time the panel opens. */
class GetIssueLinkedThreads extends Query.Service<GetIssueLinkedThreads>()(
  "issues/GetIssueLinkedThreads",
  {
    args: { reference: IssueRefArgs },
    success: LinkedThreads,
    error: SourceControlApi.SourceControlError,
    staleTime: "0 millis",
    tags: [IssueDetailTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) =>
        api
          .issueLinkedThreads({
            tracker: reference.tracker,
            host: reference.host,
            scope: reference.scope,
            key: reference.key,
          })
          .pipe(Effect.map((linked) => linked.threads));
    }),
  );
}

/** Reads the issue again after a write or Refresh, or only its linked threads after a link. */
export class ReloadIssue extends Command.Service<ReloadIssue>()("issues/ReloadIssue", {
  args: { reference: IssueRefArgs, linked: Schema.NullOr(IssueRefArgs), detail: Schema.Boolean },
  success: Component.Noop,
  invalidates: ({ reference, linked, detail }) => [
    ...(detail ? [GetIssue.entry({ reference })] : []),
    ...(linked === null ? [] : [GetIssueLinkedThreads.entry({ reference: linked })]),
  ],
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
}

type IssueResult = AsyncResult.AsyncResult<IssueDetail, SourceControlApi.SourceControlError>;

/** The issue shown: the latest read, or the one a failed refresh kept. */
const issueOf = (result: IssueResult): IssueDetail | null =>
  Option.getOrNull(AsyncResult.value(result));

const failureOf = (result: IssueResult): string | null =>
  AsyncResult.isFailure(result)
    ? Option.match(AsyncResult.error(result), {
        onNone: () => null,
        onSome: SourceControlApi.describeSourceControlError,
      })
    : null;

/** A failed linked-threads read shows no links, as apps/web's. */
/** The issue's linked threads the tag filter leaves visible, as apps/web's visibleLinkedThreads. */
const linkedOf = (
  result: AsyncResult.AsyncResult<typeof LinkedThreads.Type, SourceControlApi.SourceControlError>,
  filter: TagFilter | null,
) => {
  if (!AsyncResult.isSuccess(result)) return [];
  return filter === null
    ? result.value
    : result.value.filter((thread) =>
        tagFilterShowsLinked(filter, { environmentId: thread.environmentId, threadId: thread.id }),
      );
};

/** The older comments read for this page of the issue; a newer page starts over. */
const olderOf = (older: OlderComments | null, detail: IssueDetail): OlderComments =>
  older !== null && older.from === detail.commentsCursor
    ? older
    : { from: detail.commentsCursor, comments: [], cursor: detail.commentsCursor };

/**
 * The issue as its thread links name it: a link may leave the host out, and the links read only
 * once the loaded issue names it, as apps/web's `reference.host ?? detail.host`.
 */
const linkedReference = (reference: IssueRefArgs, detailHost: string): IssueRefArgs | null => {
  const host = reference.host || detailHost;
  return host.length === 0 ? null : { ...reference, host };
};

const reload = (reference: IssueRefArgs, detailHost: string, detail = true) =>
  ReloadIssue.make({ reference, linked: linkedReference(reference, detailHost), detail });

class LinkIssueToThread extends Command.Service<LinkIssueToThread>()("issues/LinkIssueToThread", {
  args: {
    ...ScopedProjectRef.fields,
    threadId: ThreadId,
    tracker: IssueTrackerKind,
    host: Schema.String,
    scope: Schema.String,
    key: Schema.String,
    url: Schema.String,
    displayKey: Schema.String,
    title: Schema.String,
  },
  success: IssueDetailPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) => (input) =>
        api.linkIssueToThread(input).pipe(
          Effect.match({
            onSuccess: () => IssueDetailPanelMessage.SucceededLinkThread(),
            onFailure: (error) =>
              IssueDetailPanelMessage.FailedLinkThread({
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        ),
    ),
  );
}

class LoadOlderComments extends Command.Service<LoadOlderComments>()("issues/LoadOlderComments", {
  args: { reference: IssueRefArgs, cursor: Schema.String },
  success: IssueDetailPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, cursor }) =>
        api.issueComments({ ...toIssueRef(reference), cursor }).pipe(
          Effect.match({
            onSuccess: (page) =>
              IssueDetailPanelMessage.SucceededLoadOlderComments({
                comments: page.comments,
                nextCursor: page.nextCursor,
              }),
            onFailure: (error) =>
              IssueDetailPanelMessage.FailedLoadOlderComments({
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
    }),
  );
}

function writeNotice(write: IssueWrite, m: Messages): string {
  switch (write._tag) {
    case "SetState":
      return m(msg`Moved to ${{ state: write.state }}`);
    case "Comment":
      return m(msg("Comment posted"));
    case "Reaction":
      return write.reacted ? m(msg("Reaction added")) : m(msg("Reaction removed"));
    case "Update":
      return write.title !== null
        ? m(msg("Title saved"))
        : write.body !== null
          ? m(msg("Description saved"))
          : write.labels !== null
            ? m(msg("Labels updated"))
            : m(msg("Assignees updated"));
  }
}

function writeFailure(write: IssueWrite, detail: string, m: Messages): string {
  const title = (() => {
    switch (write._tag) {
      case "SetState":
        return m(msg("The state could not be changed"));
      case "Comment":
        return m(msg("The comment could not be posted"));
      case "Reaction":
        return m(msg("The reaction could not be saved"));
      case "Update":
        return write.labels !== null
          ? m(msg("Could not change labels"))
          : write.assignees !== null
            ? m(msg("Could not change assignees"))
            : m(msg("The issue could not be updated"));
    }
  })();
  return failure(title, detail, m);
}

/** A failure's title and the host's reason, read as one line. */
const failure = (title: string, detail: string, m: Messages) => m(msg`${{ title }}. ${{ detail }}`);

export class WriteIssue extends Command.Service<WriteIssue>()("issues/WriteIssue", {
  args: { reference: IssueRefArgs, write: IssueWrite },
  success: IssueDetailPanelMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, write }) => {
        const ref = toIssueRef(reference);
        const run = ((): Effect.Effect<void, SourceControlApi.SourceControlError> => {
          switch (write._tag) {
            case "SetState":
              return api.setIssueState({ ...ref, state: write.state });
            case "Comment":
              return api.commentOnIssue({
                ...ref,
                body: write.body,
                ...(write.audience === undefined ? {} : { audience: write.audience }),
              });
            case "Reaction":
              return api.reactToIssue({
                ...ref,
                ...(write.subjectId === null ? {} : { subjectId: write.subjectId }),
                content: write.content,
                reacted: write.reacted,
              });
            case "Update":
              return api.updateIssue({
                ...ref,
                ...(write.title === null ? {} : { title: write.title }),
                ...(write.body === null ? {} : { body: write.body }),
                ...(write.labels === null ? {} : { labels: write.labels }),
                ...(write.assignees === null ? {} : { assignees: write.assignees }),
              });
          }
        })();
        return run.pipe(
          Effect.match({
            onSuccess: () => IssueDetailPanelMessage.SucceededWriteIssue({ write }),
            onFailure: (error) =>
              IssueDetailPanelMessage.FailedWriteIssue({
                write,
                message:
                  readableFailure(error) ?? SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
      };
    }),
  );
}

class LoadIssueCandidates extends Command.Service<LoadIssueCandidates>()(
  "issues/LoadIssueCandidates",
  {
    args: { reference: IssueRefArgs },
    success: IssueDetailPanelMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) =>
        api.issueCandidates(toIssueScopeRef(reference)).pipe(
          Effect.match({
            onSuccess: (candidates) =>
              IssueDetailPanelMessage.SucceededLoadCandidates({ candidates }),
            onFailure: (error) =>
              IssueDetailPanelMessage.FailedLoadCandidates({
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
    }),
  );
}

function Markdown<M>(
  h: Html.H<M>,
  input: {
    readonly key: string;
    readonly markdown: string;
    readonly theme: "dark" | "light";
    /** The issue's tracker and page, where its root-relative uploads live. */
    readonly mediaPage: { readonly provider: string; readonly url: string };
  },
) {
  return WordsMarkdown(h, {
    key: `${input.key}:${input.theme}`,
    props: {
      markdown: input.markdown,
      theme: input.theme,
      mediaPage: input.mediaPage,
      className: "t3-words-markdown t3-chat-markdown w-full min-w-0 [word-break:break-word]",
    },
  });
}

// apps/web's ComposerSurface Shell and Host: the chat composer's glass card, outline included.
const COMPOSER_SHELL_CLASS = [
  "pointer-events-auto @container/composer-surface group/composer-surface relative isolate mx-auto w-full",
  "[--chat-composer-glass-surface:var(--card)] [--chat-composer-outline:rgb(0_0_0/8%)] [--chat-composer-contrast-outline:color-mix(in_srgb,var(--chat-composer-outline),var(--foreground)_var(--appearance-contrast-border-boost))]",
  "dark:[--chat-composer-glass-surface:var(--surface-raised)] dark:[--chat-composer-highlight:rgb(255_255_255/3%)] dark:[--chat-composer-outline:color-mix(in_srgb,var(--color-white)_5%,transparent)]",
  "[html[data-theme-id]_&]:[--chat-composer-glass-surface:var(--app-theme-surface-raised)] [html[data-theme-id]_&]:[--chat-composer-outline:var(--app-theme-toolbar-border)]",
  "before:pointer-events-none before:absolute before:inset-0 before:z-0 before:rounded-2xl before:bg-(--chat-composer-glass-surface)/(--glass-opacity) before:glass-backdrop",
  "not-supports-[((backdrop-filter:blur(1px))_or_(-webkit-backdrop-filter:blur(1px)))]:before:bg-(--chat-composer-glass-surface)",
].join(" ");
const COMPOSER_HOST_CLASS = [
  "relative z-10 flex w-full flex-col rounded-2xl shadow-composer after:z-1 dark:shadow-none",
  "after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-(--chat-composer-contrast-outline) dark:after:inset-shadow-2xs dark:after:inset-shadow-(color:--chat-composer-highlight)",
].join(" ");

type ActivityEntry =
  | { readonly kind: "comment"; readonly at: string; readonly comment: IssueComment }
  | { readonly kind: "event"; readonly at: string; readonly event: IssueEvent };

export const IssueDetailPanel = Html.component({
  name: "IssueDetailPanel",
  props: IssueDetailPanelProps,
  model: IssueDetailPanelModel,
  message: IssueDetailPanelMessage,
  events: IssueDetailPanelEvents,
  reads: { now: AppClock, i18n: I18n, tagFilter: { provider: ThreadTagFilter, optional: true } },
  queries: {
    issue: {
      query: GetIssue,
      args: ({ props }) => ({ reference: props.reference }),
      // The list mirrors each settled read of the issue.
      onChange: (result) =>
        AsyncResult.isSuccess(result) && !result.waiting
          ? IssueDetailPanelMessage.ReceivedIssue({ detail: result.value })
          : undefined,
    },
    // apps/web's IssueAssigneePicker: a tracker that lists only its first page of people searches
    // the rest for the typed text, once typing pauses.
    peopleSearch: {
      queryMany: SearchIssueAssignees,
      debounce: "250 millis",
      args: ({ props, model }) => {
        const query = model.picker === "assignees" ? assigneeSearchQuery(model.pickerQuery) : "";
        if (query.length === 0 || model.candidates?.assigneeSearch !== true) return [];
        const { key: _key, ...scope } = props.reference;
        return [{ ...scope, query }];
      },
      restore: false,
    },
    linkedThreads: {
      query: GetIssueLinkedThreads,
      args: ({ props, model }) => {
        const reference = linkedReference(props.reference, model.detailHost);
        return reference === null ? undefined : { reference };
      },
    },
  },
})
  .make({
    init: ($) =>
      $.set({
        older: null,
        loadingOlder: false,
        notice: null,
        writeError: null,
        pending: null,
        editingTitle: null,
        titleSaved: false,
        titleReopened: false,
        editingBody: null,
        previewingBody: false,
        commentDraft: "",
        audience: "internal",
        audienceMenuOpen: false,
        picker: null,
        pickerQuery: "",
        pickerError: null,
        candidates: null,
        reactionPickerFor: null,
        stateMenuOpen: false,
        collapsedSections: [],
        threadPicker: null,
        detailHost: "",
        nowMs: 0,
      }).run(
        ReadIssueCommentDraft.make({ key: draftKeyOf($.props.reference) }).pipe(
          Command.map((draft) => IssueDetailPanelMessage.RestoredCommentDraft({ draft })),
        ),
      ),
    update: {
      // apps/web's thread.copyReference on an issue tab: its link, once it is known.
      RequestedCopyReference: ($) => {
        const url = issueOf($.queries.issue)?.url ?? $.props.seed?.url ?? "";
        return url.length === 0
          ? $
          : $.run(
              CopyReference.make({
                target: issueCopyTarget(url, messagesFor($.reads.i18n.locale)),
              }),
            );
      },
      ToggledReactionPicker: ($, { subject }) =>
        $.evolve({ reactionPickerFor: (open) => (open === subject ? null : subject) }),
      PressedToggleReaction: ($, { subject, content, reacted }) =>
        $.run(
          WriteIssue.make({
            reference: $.props.reference,
            write: IssueWrite.Reaction({
              subjectId: subject === BODY_SUBJECT ? null : subject,
              content,
              reacted,
            }),
          }),
        ),
      PressedCopy: ($, { text, label }) =>
        $.run(
          CopyToClipboard.make({ text, label }).pipe(
            Command.map((result) => IssueDetailPanelMessage.SucceededCopy(result)),
          ),
        ),
      SucceededCopy: ($, { label, copied }) =>
        $.evolve(
          copied
            ? {
                notice: label,
                writeError: null,
              }
            : {
                writeError: messagesFor($.reads.i18n.locale)(msg("Clipboard API unavailable.")),
                notice: null,
              },
        ),
      ReceivedIssue: ($, { detail }) =>
        $.evolve({ detailHost: detail.host }).emit(
          IssueDetailPanelEvents.Changed({
            stateName: detail.state.name,
            stateCategory: detail.state.category,
            title: detail.title,
            commentCount: detail.commentCount,
            url: detail.url,
          }),
        ),
      SucceededLoadOlderComments: ($, { comments, nextCursor }) => {
        const detail = issueOf($.queries.issue);
        if (detail === null) return $.evolve({ loadingOlder: false });
        const older = olderOf($.model.older, detail);
        return $.evolve({
          loadingOlder: false,
          older: { ...older, comments: [...comments, ...older.comments], cursor: nextCursor },
        });
      },
      FailedLoadOlderComments: ($, { message }) =>
        $.evolve({
          loadingOlder: false,
          writeError: (() => {
            const m = messagesFor($.reads.i18n.locale);
            return failure(m(msg("Older comments could not be read")), message, m);
          })(),
        }),
      SucceededWriteIssue: ($, { write }) =>
        $.evolve({
          reactionPickerFor: null,
          pending: null,
          notice: writeNotice(write, messagesFor($.reads.i18n.locale)),
          writeError: null,
          ...(write._tag === "Comment" ? { commentDraft: "", audience: "internal" as const } : {}),
          // apps/web: a save closes only its own editor. One reopened during the save stays open,
          // moved on to the saved title if it still showed the title the save replaced.
          ...(write._tag === "Update" && write.title !== null
            ? $.model.titleReopened && $.model.editingTitle !== null
              ? {
                  titleReopened: false,
                  editingTitle:
                    $.model.editingTitle === issueOf($.queries.issue)?.title
                      ? write.title
                      : $.model.editingTitle,
                }
              : { editingTitle: null, titleSaved: true, titleReopened: false }
            : {}),
          ...(write._tag === "Update" && write.body !== null ? { editingBody: null } : {}),
        }).run(
          reload($.props.reference, $.model.detailHost),
          ...(write._tag === "Comment"
            ? [SaveIssueCommentDraft.make({ key: draftKeyOf($.props.reference), draft: null })]
            : []),
        ),
      FailedWriteIssue: ($, { write, message }) =>
        $.evolve({
          pending: null,
          writeError: writeFailure(write, message, messagesFor($.reads.i18n.locale)),
          notice: null,
        }),
      SucceededLoadCandidates: ($, { candidates }) => $.evolve({ candidates, pickerError: null }),
      FailedLoadCandidates: ($, { message }) => $.evolve({ pickerError: message }),
      PressedRefresh: ($) =>
        $.evolve({ notice: null, writeError: null }).run(
          reload($.props.reference, $.model.detailHost),
        ),
      PressedRetry: ($) => $.run(reload($.props.reference, $.model.detailHost)),
      Ticked: ($, { nowMs }) => $.evolve({ nowMs }),
      PressedLoadOlder: ($) => {
        const detail = issueOf($.queries.issue);
        const cursor = detail === null ? null : olderOf($.model.older, detail).cursor;
        return cursor === null || $.model.loadingOlder
          ? $
          : $.evolve({ loadingOlder: true }).run(
              LoadOlderComments.make({ reference: $.props.reference, cursor }),
            );
      },
      DismissedNotice: ($) => $.evolve({ notice: null, writeError: null }),
      RequestedOpenStateMenu: ($) => $.evolve({ stateMenuOpen: true }),
      RequestedCloseStateMenu: ($) => $.evolve({ stateMenuOpen: false }),
      ToggledSection: ($, { id }) =>
        $.evolve({
          collapsedSections: (ids) =>
            ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id],
        }),
      SelectedIssueState: ($, { state }) => {
        const detail = issueOf($.queries.issue);
        if (!detail || state === detail.state.name || $.model.pending !== null) return $;
        return $.evolve({
          pending: "state",
          notice: null,
          writeError: null,
          stateMenuOpen: false,
        }).run(
          WriteIssue.make({ reference: $.props.reference, write: IssueWrite.SetState({ state }) }),
        );
      },
      PressedLinkToThread: ($) => $.evolve({ threadPicker: { linking: false } }),
      ClosedThreadPicker: ($) => $.evolve({ threadPicker: null }),
      PickedThread: ($, { threadId }) => {
        const detail = issueOf($.queries.issue);
        const picker = $.model.threadPicker;
        if (detail === null || picker === null || picker.linking) return $;
        const { reference } = $.props;
        return $.evolve({ threadPicker: { linking: true } }).run(
          LinkIssueToThread.make({
            threadId,
            environmentId: reference.environmentId,
            projectId: reference.projectId,
            tracker: reference.tracker,
            host: reference.host || detail.host,
            scope: reference.scope,
            key: reference.key,
            url: detail.url,
            displayKey: detail.displayKey,
            title: detail.title,
          }),
        );
      },
      SucceededLinkThread: ($) =>
        $.evolve({ threadPicker: null }).run(reload($.props.reference, $.model.detailHost, false)),
      FailedLinkThread: ($, { message }) =>
        $.evolve({
          threadPicker: (picker) => (picker === null ? null : { linking: false }),
          writeError: (() => {
            const m = messagesFor($.reads.i18n.locale);
            return failure(m(msg("Could not link the issue")), message, m);
          })(),
        }),
      PressedEditTitle: ($) =>
        $.evolve({
          editingTitle: issueOf($.queries.issue)?.title ?? "",
          titleSaved: false,
          titleReopened: $.model.pending === "title",
        }),
      UpdatedTitleDraft: ($, { value }) => $.evolve({ editingTitle: value }),
      PressedSaveTitle: ($) => {
        const title = $.model.editingTitle?.trim() ?? "";
        if ($.model.pending !== null) return $;
        // apps/web: an empty or unchanged title closes the editor as Cancel does.
        if (title.length === 0 || title === issueOf($.queries.issue)?.title) {
          return $.evolve({ editingTitle: null }).run(focusEditButton(EditTitleButton));
        }
        return $.evolve({ pending: "title", titleReopened: false }).run(
          WriteIssue.make({
            reference: $.props.reference,
            write: IssueWrite.Update({ title, body: null, labels: null, assignees: null }),
          }),
        );
      },
      PressedCancelTitle: ($) =>
        $.evolve({ editingTitle: null }).run(focusEditButton(EditTitleButton)),
      PressedEditBody: ($) =>
        $.evolve({
          editingBody: issueOf($.queries.issue)?.body ?? "",
          previewingBody: false,
          // A collapsed description opens, so the draft it edits shows.
          collapsedSections: (ids) => ids.filter((id) => id !== "description"),
        }),
      UpdatedBodyDraft: ($, { value }) => $.evolve({ editingBody: value }),
      ChangedBodyMode: ($, { preview }) =>
        preview
          ? $.evolve({ previewingBody: true })
          : $.evolve({ previewingBody: false }).run(
              HtmlCommand.focus(DescriptionDraft, () => Component.noop),
            ),
      PressedSaveBody: ($) => {
        if ($.model.editingBody === null || $.model.pending !== null) return $;
        return $.evolve({ pending: "body" }).run(
          WriteIssue.make({
            reference: $.props.reference,
            write: IssueWrite.Update({
              title: null,
              body: $.model.editingBody,
              labels: null,
              assignees: null,
            }),
          }),
        );
      },
      PressedCancelBody: ($) =>
        $.evolve({ editingBody: null }).run(focusEditButton(EditDescriptionButton)),
      UpdatedCommentDraft: ($, { value }) =>
        $.evolve({ commentDraft: value }).run(
          SaveIssueCommentDraft.make({
            key: draftKeyOf($.props.reference),
            draft: { body: value, audience: $.model.audience },
          }),
        ),
      // apps/web keeps each issue's unsent comment while the app runs.
      RestoredCommentDraft: ($, { draft }) =>
        draft === null || $.model.commentDraft !== ""
          ? $
          : $.evolve({ commentDraft: draft.body, audience: draft.audience }),
      ToggledAudienceMenu: ($, { open }) => $.evolve({ audienceMenuOpen: open }),
      PickedAudience: ($, { audience }) => {
        const picked = audience === "public" ? "public" : "internal";
        return $.evolve({ audience: picked, audienceMenuOpen: false }).run(
          SaveIssueCommentDraft.make({
            key: draftKeyOf($.props.reference),
            draft: { body: $.model.commentDraft, audience: picked },
          }),
        );
      },
      PressedSubmitComment: ($) => {
        if ($.model.commentDraft.trim().length === 0 || $.model.pending !== null) return $;
        return $.evolve({ pending: "comment", notice: null, writeError: null })
          .run(HtmlCommand.focus(CommentForm, () => Component.noop, { preventScroll: true }))
          .run(
            WriteIssue.make({
              reference: $.props.reference,
              write: IssueWrite.Comment({
                body: $.model.commentDraft,
                ...(issueOf($.queries.issue)?.commentAudiences === true
                  ? { audience: $.model.audience }
                  : {}),
              }),
            }),
          );
      },
      ClosedPicker: ($) => $.evolve({ picker: null }),
      PressedLinkedThreads: ($) => {
        const detail = issueOf($.queries.issue);
        return detail === null
          ? $
          : $.emit(
              IssueDetailPanelEvents.RequestedOpenCommandPalette({
                query: detail.url,
                linkedThreads: linkedOf(
                  $.queries.linkedThreads,
                  $.reads.tagFilter?.filter ?? null,
                ).map((thread) => ({
                  thread: { environmentId: thread.environmentId, threadId: thread.id },
                  title: thread.title,
                  archived: thread.archivedAt !== null,
                })),
              }),
            );
      },
      PressedOpenPicker: ($, { picker }) =>
        $.model.picker === picker
          ? $
          : $.evolve({ picker, pickerQuery: "", pickerError: null }).run(
              LoadIssueCandidates.make({ reference: $.props.reference }),
            ),
      UpdatedPickerQuery: ($, { value }) => $.evolve({ pickerQuery: value }),
      PressedToggleLabel: ($, { name }) => {
        const detail = issueOf($.queries.issue);
        if (!detail) return $;
        const names = detail.labels.map((label) => label.name);
        const labels = names.includes(name) ? names.filter((n) => n !== name) : [...names, name];
        return $.run(
          WriteIssue.make({
            reference: $.props.reference,
            write: IssueWrite.Update({ title: null, body: null, labels, assignees: null }),
          }),
        );
      },
      PressedToggleAssignee: ($, { candidate }) => {
        const detail = issueOf($.queries.issue);
        if (!detail) return $;
        // Each pick writes at once; a single-assignee tracker (Linear, Jira) replaces or clears.
        const assignees = issueAssigneesAfterPicks(
          detail,
          issueAssigneeSelection(detail, new Map()).toggle(candidate),
        );
        if (assignees === null) return $;
        return $.run(
          WriteIssue.make({
            reference: $.props.reference,
            write: IssueWrite.Update({ title: null, body: null, labels: null, assignees }),
          }),
        );
      },
    },
    subscriptions: ({ props, model, queries }) => [
      (() => {
        const detail = issueOf(queries.issue);
        if (detail === null) return null;
        const times = [
          detail.createdAt,
          ...(detail.closedAt ? [detail.closedAt] : []),
          ...(model.older?.comments ?? []).map((comment) => comment.createdAt),
          ...detail.comments.map((comment) => comment.createdAt),
          ...detail.events.map((event) => event.createdAt),
        ];
        return Subscription.make(
          `issue-ages:${times.length}:${detail.createdAt}`,
          Stream.fromEffectRepeat(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const waits = times.flatMap((time) => msUntilRelativeTimeChange(time, now) ?? []);
              yield* Effect.sleep(waits.length === 0 ? 86_400_000 : Math.min(...waits));
              return IssueDetailPanelMessage.Ticked({ nowMs: yield* Clock.currentTimeMillis });
            }),
          ),
        );
      })(),
      props.copyRequest !== undefined &&
        Subscription.make(
          `copy-reference:${props.copyRequest}`,
          Stream.make(IssueDetailPanelMessage.RequestedCopyReference()),
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const result = h.queries.issue;
      const detail = issueOf(result);
      const error = failureOf(result);
      if (detail === null) {
        const hostUrl = h.props.url ?? h.props.seed?.url;
        return !AsyncResult.isFailure(result) || result.waiting
          ? IssueDetailGhost(h, h.props.seed ?? null, m, appClockMs(h.reads.now))
          : Empty(h, {
              icon: LucideIcon(h, CircleDot, { size: 18 }),
              title: m(msg("Could not load this issue")),
              description: error ?? undefined,
              children: [
                Button(h, {
                  variant: "outline",
                  size: "compact",
                  onPress: IssueDetailPanelMessage.PressedRetry(),
                }).children(m(msg("Retry"))),
                hostUrl
                  ? LinkButton(h, { href: hostUrl, variant: "outline", size: "compact" }).children(
                      m(
                        msg`Open on ${{ provider: providerPresentation(h.props.reference.tracker).name }}`,
                      ),
                    )
                  : null,
              ],
            });
      }
      const Msg = IssueDetailPanelMessage;
      const access = issueWriteAccess(detail, true, m);
      const stateChoices = access.states.length > 0 ? detail.states : [];
      const pending = model.pending;
      const older = olderOf(model.older, detail);
      const linkedThreads = linkedOf(h.queries.linkedThreads, h.reads.tagFilter?.filter ?? null);
      const nowMs = Math.max(model.nowMs, appClockMs(h.reads.now));
      const issueKey = {
        tracker: h.props.reference.tracker,
        host: h.props.reference.host || detail.host,
        scope: h.props.reference.scope,
        key: h.props.reference.key,
      };

      const activity: ReadonlyArray<ActivityEntry> = [
        ...[...older.comments, ...detail.comments].map((comment): ActivityEntry => ({
          kind: "comment",
          at: comment.createdAt,
          comment,
        })),
        ...detail.events.map((event): ActivityEntry => ({
          kind: "event",
          at: event.createdAt,
          event,
        })),
      ].toSorted((a, b) => a.at.localeCompare(b.at));

      const pickerPanel = (kind: "labels" | "assignees") => {
        if (model.picker !== kind) return null;
        const candidates = model.candidates;
        const peopleQuery = assigneeSearchQuery(model.pickerQuery);
        const search = h.queries.peopleSearch.find(({ args }) => args.query === peopleQuery);
        const people =
          kind === "assignees" && candidates !== null
            ? issueAssigneeSearchView({
                detail,
                loaded: candidates.assignees,
                searchable: candidates.assigneeSearch === true,
                query: model.pickerQuery,
                // The search answering what is typed now; an older one's answer never shows.
                debouncedQuery: search === undefined ? "" : model.pickerQuery.trim(),
                search: {
                  data: search && AsyncResult.isSuccess(search.result) ? search.result.value : null,
                  isPending:
                    search === undefined ||
                    AsyncResult.isInitial(search.result) ||
                    AsyncResult.isWaiting(search.result),
                  error:
                    search && AsyncResult.isFailure(search.result)
                      ? m(msg("The people could not be read"))
                      : null,
                },
              })
            : null;
        const rows =
          candidates === null
            ? []
            : kind === "labels"
              ? matchingIssueLabels(candidates.labels, model.pickerQuery).map((label) => {
                  const applied = detail.labels.some((l) => l.name === label.name);
                  return Button(h, {
                    variant: "picker-row",
                    size: "compact",
                    onPress: Msg.PressedToggleLabel({ name: label.name }),
                  })
                    .key(label.name)
                    .attr("role", "menuitemcheckbox")
                    .attr("aria-checked", applied ? "true" : "false")
                    .children(
                      h.span.class("w-3 shrink-0").children(applied ? Icons.check(h, 11) : null),
                      LabelChip(h, label),
                    );
                })
              : (people?.candidates ?? []).map((person) => {
                  const assigned = issueAssigneeSelection(detail, new Map()).selected(person);
                  return Button(h, {
                    variant: "picker-row",
                    size: "compact",
                    onPress: Msg.PressedToggleAssignee({ candidate: person }),
                  })
                    .key(person.id)
                    .attr("role", "menuitemcheckbox")
                    .attr("aria-checked", assigned ? "true" : "false")
                    .children(
                      h.span.class("w-3 shrink-0").children(assigned ? Icons.check(h, 11) : null),
                      ActorLabel(h, person),
                    );
                });
        return h.div.class("flex max-h-72 flex-col gap-1 overflow-y-auto p-2").children(
          Input(h, {
            size: "sm",
            value: model.pickerQuery,
            onUpdate: (value) => Msg.UpdatedPickerQuery({ value }),
          })
            .attr("type", "search")
            .attr(
              "aria-label",
              kind === "labels" ? m(msg("Search labels")) : m(msg("Search people")),
            )
            .attr(
              "placeholder",
              kind === "labels" ? m(msg("Search labels")) : m(msg("Search people")),
            ),
          model.pickerError || people?.error
            ? h.p
                .class("text-[11px] text-destructive")
                .children(model.pickerError ?? people?.error ?? null)
            : candidates === null || people?.pending === true
              ? h.p.class(`text-[11px] ${MUTED}`).children(m(msg("Loading…")))
              : rows.length === 0
                ? h.p
                    .class(`text-[11px] ${MUTED}`)
                    .children(
                      kind === "labels"
                        ? m(msg("No label matches that."))
                        : m(msg("Nobody matches that.")),
                    )
                : rows,
          candidates?.truncated
            ? h.p
                .class(`text-[10px] ${MUTED}`)
                .children(
                  kind === "labels"
                    ? m(msg("More labels exist than are listed here."))
                    : m(msg("More people exist than are listed here.")),
                )
            : null,
        );
      };

      const dismiss = Button(h, {
        variant: "ghost-muted",
        size: "icon-micro",
        onPress: Msg.DismissedNotice(),
      })
        .attr("aria-label", m(msg("Dismiss")))
        .children(LucideIcon(h, X, { size: 12 }));

      const section = <
        A extends View.Children<IssueDetailPanelMessage>,
        C extends View.Children<IssueDetailPanelMessage>,
      >(
        id: string,
        title: string,
        actions: A,
        children: C,
      ) => {
        const open = !model.collapsedSections.includes(id);
        return h.section
          .key(`section:${id}`)
          .class("group")
          .attr("aria-label", title)
          .children(
            h.div.class("sticky top-0 z-10 flex w-full items-center bg-background pr-4").children(
              PlainButton(h, { onPress: Msg.ToggledSection({ id }) })
                .attr("aria-expanded", open ? "true" : "false")
                .class(
                  "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-4 py-3 text-left text-xs font-medium text-muted-foreground hover:text-foreground",
                )
                .children(
                  h.span.children(title),
                  h.span
                    .class("text-muted-foreground/60 transition-transform", open ? "rotate-90" : "")
                    .children(LucideIcon(h, ChevronRight, { size: 14 })),
                ),
              actions,
            ),
            open ? h.div.class("px-4 pb-4").children(children) : null,
          );
      };

      const metaRow = <C extends View.Children<IssueDetailPanelMessage>>(
        icon: LucideIconNode,
        label: string,
        content: C,
      ) =>
        h.div
          .class(
            "grid min-h-7 min-w-0 grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 text-xs sm:min-h-6",
          )
          .children(
            h.span
              .class("flex items-center gap-1.5 text-muted-foreground")
              .children(LucideIcon(h, icon, { size: 14 }), label),
            h.span.class("min-w-0 text-foreground").children(content),
          );

      // apps/web's PullRequestEditButton: shown while the pointer or focus is in its group.
      const editButton = (
        label: string,
        onPress: IssueDetailPanelMessage,
        ref: typeof EditTitleButton,
        refocus = false,
      ) => {
        const button = Button(h, { variant: "ghost-muted", size: "icon-xs", onPress })
          .ref(ref)
          .attr("aria-label", label)
          .children(LucideIcon(h, Pencil, { size: 12 }));
        return h.span
          .class(
            "flex shrink-0 opacity-0 transition-opacity pointer-coarse:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none",
          )
          .children(refocus ? button.onMount(RefocusEditTitle({})) : button);
      };

      // apps/web's IssueLabelPicker / IssueAssigneePicker: a + trigger with the choices in a popover.
      const pickerButton = (picker: "labels" | "assignees") =>
        Popover.Root(h, {
          key: `picker:${picker}`,
          props: {
            open: model.picker === picker,
            side: "bottom",
            align: "start",
            sideOffset: 4,
            modal: true,
          },
          onEmit: Popover.events(h, {
            onOpen: () => Msg.PressedOpenPicker({ picker }),
            onClose: () => Msg.ClosedPicker(),
          }),
          view: (popover) =>
            h.span.class("inline-flex").children(
              Button(h, {
                variant: "ghost-muted",
                size: "icon-xs",
                element: popover.trigger({ element: h.button }),
              })
                .attr(
                  "aria-label",
                  picker === "labels" ? m(msg("Change labels")) : m(msg("Change assignees")),
                )
                .children(
                  LucideIcon(h, picker === "labels" ? Tag : UserPlus).attr("class", "size-3.5"),
                ),
              Popover.Content(h, popover, {
                popupClass: "w-64 p-0",
                children: [pickerPanel(picker)],
              }),
            ),
        });

      const otherStates = stateChoices.filter((state) => state.name !== detail.state.name);
      const stateControl =
        otherStates.length > 0
          ? Menu.Root(h, {
              key: "issue-state",
              props: {
                open: model.stateMenuOpen,
                items: otherStates.map((state) => ({ value: state.name, label: state.name })),
                side: "bottom",
                align: "end",
              },
              onEmit: Menu.events(h, {
                onOpen: () => Msg.RequestedOpenStateMenu(),
                onClose: () => Msg.RequestedCloseStateMenu(),
                onPick: (state) => Msg.SelectedIssueState({ state }),
              }),
              view: (menu) =>
                h.div.class("contents").children(
                  Button(h, {
                    variant: "outline",
                    size: "xs",
                    disabled: pending === "state",
                    element: menu.trigger({ element: h.button }),
                  })
                    .attr("aria-label", m(msg`Issue state, ${{ state: detail.state.name }}`))
                    .children(
                      IssueStateGlyph(h, detail.state, 14),
                      detail.state.name,
                      LucideIcon(h, ChevronDown, { size: 12 }),
                    ),
                  Menu.Popup(h, menu).children(
                    otherStates.map((state) =>
                      Menu.Item(h, menu, { value: state.name })
                        .key(state.name)
                        .attr("aria-label", state.name)
                        .children(IssueStateGlyph(h, state, 14), state.name),
                    ),
                  ),
                ),
            })
          : h.span
              .class("flex shrink-0 items-center gap-1 font-medium")
              .children(IssueStateGlyph(h, detail.state, 14), detail.state.name);

      const comment = (entry: IssueComment) =>
        h.article
          .key(`c:${entry.id}`)
          .class(
            "flex flex-col gap-2 rounded-lg border border-border/60 p-3 [contain-intrinsic-block-size:96px] [content-visibility:auto]",
          )
          .children(
            h.h3.children(
              h.span
                .class(
                  "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground",
                )
                .children(
                  ActorLabel(h, entry.author),
                  entry.url
                    ? h.a
                        .attr("href", entry.url)
                        .attr("target", "_blank")
                        .attr("rel", "noopener noreferrer")
                        .class("hover:text-foreground hover:underline")
                        .children(formatRelativeTimeLabel(entry.createdAt, m, nowMs))
                    : h.span.children(formatRelativeTimeLabel(entry.createdAt, m, nowMs)),
                ),
            ),
            Markdown(h, {
              key: `issue-c:${entry.id}`,
              markdown: entry.body,
              theme: h.props.theme,
              mediaPage: { provider: detail.tracker, url: detail.url },
            }),
            entry.reactions !== undefined
              ? ReactionBar(h, {
                  reactions: entry.reactions,
                  m,
                  canReact: access.react,
                  pickerOpen: model.reactionPickerFor === entry.id,
                  onToggle: (content, reacted) =>
                    Msg.PressedToggleReaction({ subject: entry.id, content, reacted }),
                  onTogglePicker: Msg.ToggledReactionPicker({ subject: entry.id }),
                })
              : null,
          );

      const event = (entry: IssueEvent) =>
        h.div
          .key(`e:${entry.id}`)
          .class(
            "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-muted-foreground",
          )
          .children(
            ActorLabel(h, entry.actor),
            entry.reference
              ? h.a
                  .attr("href", entry.reference.url)
                  .attr("target", "_blank")
                  .attr("rel", "noopener noreferrer")
                  .class("hover:text-foreground hover:underline")
                  .children(issueEventSentence(entry, m))
              : h.span.children(issueEventSentence(entry, m)),
            h.span.children(formatRelativeTimeLabel(entry.createdAt, m, nowMs)),
          );

      const canSubmit =
        access.comment && pending !== "comment" && model.commentDraft.trim().length > 0;

      const content = h.div.class("relative flex h-full min-h-0 flex-col bg-background").children(
        h.div
          .class(
            "min-h-0 flex-1 scroll-pt-10 overflow-y-auto",
            detail.capabilities.comment ? "pb-32" : "",
          )
          .children(
            h.div.class("px-4 pb-1").children(
              h.div.class("flex h-7 min-w-0 items-center gap-1 text-sm sm:text-xs").children(
                h.span
                  .class("min-w-0 truncate font-medium text-muted-foreground")
                  .children(detail.scope),
                h.a
                  .attr("href", detail.url)
                  .attr("target", "_blank")
                  .attr("rel", "noopener noreferrer")
                  .attr(
                    "aria-label",
                    m(
                      msg`Open ${{ issue: detail.displayKey }} on ${{ provider: providerPresentation(issueKey.tracker).name }}`,
                    ),
                  )
                  .class(
                    "inline-flex shrink-0 items-center gap-0.5 font-medium hover:underline",
                    detail.state.category === "open"
                      ? "text-emerald-600 dark:text-emerald-300/90"
                      : "text-violet-600 dark:text-violet-300/90",
                  )
                  .children(detail.displayKey, LucideIcon(h, ExternalLink, { size: 10 })),
                h.span.class("flex-1"),
                stateControl,
                linkedThreads.length > 0
                  ? Button(h, {
                      variant: "ghost",
                      size: "xs",
                      onPress: Msg.PressedLinkedThreads(),
                    })
                      .attr(
                        "aria-label",
                        m(
                          msg`${plural({ count: linkedThreads.length }, { one: part`Linked from ${{ count: linkedThreads.length }} thread`, other: part`Linked from ${{ count: linkedThreads.length }} threads` })}`,
                        ),
                      )
                      .children(
                        LucideIcon(h, MessageSquare, { size: 14 }),
                        h.span.attr("aria-hidden", "true").children(String(linkedThreads.length)),
                      )
                  : null,
                Tooltip.Trigger(h, {
                  key: "link-to-thread",
                  label: m(msg("Link to thread")),
                  render: (trigger) =>
                    Button(h, {
                      variant: "ghost",
                      size: "icon-xs",
                      element: trigger(h.button),
                      onPress: Msg.PressedLinkToThread(),
                    })
                      .attr("aria-label", m(msg("Link to thread")))
                      .children(LucideIcon(h, Link2, { size: 14 })),
                }),
                Button(h, {
                  variant: "ghost",
                  size: "icon-xs",
                  disabled: result.waiting,
                  onPress: Msg.PressedRefresh(),
                })
                  .attr("aria-label", m(msg("Refresh issue")))
                  .children(LucideIcon(h, RefreshCw, { size: 14 })),
              ),
              error
                ? h.div
                    .class("mt-2")
                    .children(
                      Alert(h, { variant: "error", size: "sm" }).children(
                        AlertTitle(h).children(m(msg("Could not refresh this issue"))),
                        AlertDescription(h).children(error),
                      ),
                    )
                : null,
              model.notice
                ? Alert(h, { variant: "success", size: "sm" })
                    .class("mt-2 flex items-center justify-between gap-2")
                    .children(h.span.children(model.notice), dismiss)
                : null,
              model.writeError
                ? Alert(h, { variant: "error", size: "sm" })
                    .class("mt-2 flex items-center justify-between gap-2")
                    .children(h.span.children(model.writeError), dismiss)
                : null,
              model.editingTitle !== null
                ? h.form
                    .class("mt-1 flex items-center gap-2")
                    .on("submit", Msg.PressedSaveTitle())
                    .children(
                      Input(h, {
                        value: model.editingTitle,
                        onUpdate: (value) => Msg.UpdatedTitleDraft({ value }),
                      })
                        .attr("aria-label", m(msg("Issue title")))
                        .attr("dir", textDirection(model.editingTitle) ?? "auto")
                        // An input method's Escape dismisses its candidates and keeps the draft.
                        .on("keydown", ({ key, composing }) =>
                          key === "Escape" && !composing ? Msg.PressedCancelTitle() : undefined,
                        ),
                      Button(h, {
                        size: "sm",
                        type: "submit",
                        disabled: pending === "title",
                      }).children(m(msg("Save"))),
                      Button(h, {
                        size: "sm",
                        variant: "outline",
                        disabled: pending === "title",
                        onPress: Msg.PressedCancelTitle(),
                      }).children(m(msg("Cancel"))),
                    )
                : h.div
                    .class("group mt-1 flex min-w-0 items-start gap-1")
                    .children(
                      h.h2
                        .attr("dir", textDirection(detail.title))
                        .class("min-w-0 flex-1 text-base font-semibold leading-snug")
                        .children(detail.title),
                      access.edit
                        ? editButton(
                            m(msg("Edit title")),
                            Msg.PressedEditTitle(),
                            EditTitleButton,
                            model.titleSaved,
                          )
                        : null,
                    ),
              h.span
                .class(META_LINE_CLASS, "mt-2 min-h-5 text-xs text-muted-foreground")
                .children(
                  ActorLabel(h, detail.author, { emphasis: true }),
                  MetaDot(h),
                  h.span.children(
                    m(msg`opened ${{ time: formatRelativeTimeLabel(detail.createdAt, m, nowMs) }}`),
                  ),
                  detail.closedAt ? MetaDot(h) : null,
                  detail.closedAt
                    ? h.span.children(
                        m(
                          msg`closed ${{ time: formatRelativeTimeLabel(detail.closedAt, m, nowMs) }}`,
                        ),
                      )
                    : null,
                  detail.writable ? null : MetaDot(h),
                  detail.writable
                    ? null
                    : h.span.attr("title", access.blocked ?? "").children(m(msg("Read-only"))),
                ),
              WorkflowRunsAbout(h, {
                key: `workflow-runs:${detail.url}`,
                props: {
                  item: workflowRunsAboutIssue(h.props.reference, detail),
                },
              }),
            ),

            section(
              "description",
              m(msg("Description")),
              access.edit && model.editingBody === null
                ? [
                    editButton(
                      m(msg("Edit description")),
                      Msg.PressedEditBody(),
                      EditDescriptionButton,
                    ),
                  ]
                : [],
              [
                h.div.class("flex flex-col gap-2").children(
                  model.editingBody !== null
                    ? h.div.class("flex flex-col gap-2").children(
                        SegmentedControl(h, {
                          key: "description-mode",
                          label: m(msg("Markdown editor mode")),
                          value: model.previewingBody ? "preview" : "write",
                          disabled: pending === "body",
                          options: [
                            {
                              value: "write",
                              label: m(msg({ context: "verb, markdown editor mode" })`Write`),
                            },
                            {
                              value: "preview",
                              label: m(msg({ context: "markdown editor mode" })`Preview`),
                            },
                          ],
                          onChange: (mode) => Msg.ChangedBodyMode({ preview: mode === "preview" }),
                        }),
                        model.previewingBody
                          ? h.div
                              .key("description-preview")
                              .class("rounded-lg border border-border/60 px-3 py-2")
                              .children(
                                model.editingBody.trim().length === 0
                                  ? h.p
                                      .class("text-xs text-muted-foreground")
                                      .children(m(msg("Nothing to preview.")))
                                  : Markdown(h, {
                                      key: `issue-body-preview:${detail.scope}:${detail.key}`,
                                      markdown: model.editingBody,
                                      theme: h.props.theme,
                                      // Uploaded images resolve against the issue page, as in the saved description.
                                      mediaPage: { provider: detail.tracker, url: detail.url },
                                    }),
                              )
                          : null,
                        // The draft stays while previewing, so its selection and undo history do.
                        h.div
                          .key("description-draft")
                          .attr("hidden", model.previewingBody ? "" : undefined)
                          .children(
                            Textarea(h, { monospace: true })
                              .ref(DescriptionDraft)
                              .attr("rows", "10")
                              .attr("aria-label", m(msg("Description")))
                              .value(model.editingBody)
                              .on("input", ({ value }) => Msg.UpdatedBodyDraft({ value })),
                          ),
                        h.div.class("flex justify-end gap-2").children(
                          Button(h, {
                            variant: "outline",
                            size: "sm",
                            onPress: Msg.PressedCancelBody(),
                          }).children(m(msg("Cancel"))),
                          Button(h, {
                            size: "sm",
                            disabled: pending === "body",
                            onPress: Msg.PressedSaveBody(),
                          }).children(pending === "body" ? m(msg("Saving...")) : m(msg("Save"))),
                        ),
                      )
                    : Markdown(h, {
                        key: `issue-body:${detail.scope}:${detail.key}`,
                        markdown:
                          detail.body.trim().length > 0
                            ? detail.body
                            : m(msg("_No description provided._")),
                        theme: h.props.theme,
                        mediaPage: { provider: detail.tracker, url: detail.url },
                      }),
                  detail.reactions !== undefined
                    ? ReactionBar(h, {
                        reactions: detail.reactions,
                        m,
                        canReact: access.react,
                        pickerOpen: model.reactionPickerFor === BODY_SUBJECT,
                        onToggle: (content, reacted) =>
                          Msg.PressedToggleReaction({ subject: BODY_SUBJECT, content, reacted }),
                        onTogglePicker: Msg.ToggledReactionPicker({ subject: BODY_SUBJECT }),
                      })
                    : null,
                ),
              ],
            ),

            h.div.class("space-y-2 px-4 pb-3").children(
              metaRow(Tag, m(msg("Labels")), [
                h.span.class("flex min-w-0 flex-wrap items-center gap-1").children(
                  detail.labels.length === 0
                    ? h.span
                        .class("text-muted-foreground")
                        .children(m(msg({ context: "no labels" })`None`))
                    : h.span.class("contents").children(
                        detail.labels.map((label) =>
                          LabelChip(h, label, {
                            size: "default",
                            wide: true,
                          }).key(label.name),
                        ),
                      ),
                  detail.capabilities.labels && access.labels ? pickerButton("labels") : null,
                ),
              ]),
              metaRow(Users, m(msg("Assignees")), [
                h.span
                  .class("flex min-w-0 flex-wrap items-center gap-1.5")
                  .children(
                    detail.assignees.length === 0
                      ? h.span
                          .class("text-muted-foreground")
                          .children(m(msg({ context: "no assignees" })`None`))
                      : h.span
                          .class("contents")
                          .children(
                            detail.assignees.map((person) =>
                              h.span.key(person.login).children(ActorLabel(h, person)),
                            ),
                          ),
                    detail.capabilities.assignees && access.assignees
                      ? pickerButton("assignees")
                      : null,
                  ),
              ]),
            ),

            detail.linkedPullRequests.length > 0
              ? section(
                  "linked",
                  m(msg("Linked pull requests")),
                  [],
                  [
                    h.div.class("flex flex-col gap-1").children(
                      detail.linkedPullRequests.map((pr) =>
                        h.a
                          .key(pr.url)
                          .attr("href", pr.url)
                          .attr("target", "_blank")
                          .attr("rel", "noopener noreferrer")
                          .class(
                            "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/60",
                          )
                          .children(
                            PullRequestStateGlyph(h, pr, m, 14),
                            h.span
                              .class("shrink-0 font-mono text-muted-foreground tabular-nums")
                              .children(`#${pr.number}`),
                            h.span
                              .class("min-w-0 flex-1 truncate")
                              .attr("dir", textDirection(pr.title))
                              .children(pr.title),
                            pr.closesIssue
                              ? Badge(h, { variant: "outline", size: "sm" }).children(
                                  m(msg("Closes this issue")),
                                )
                              : null,
                          ),
                      ),
                    ),
                  ],
                )
              : null,

            section(
              "activity",
              detail.commentCount > 0
                ? m(msg`Activity (${{ count: detail.commentCount.toLocaleString(localeOf(m)) }})`)
                : m(msg("Activity")),
              [],
              [
                h.div.class("flex flex-col gap-3").children(
                  older.cursor !== null
                    ? Button(h, {
                        size: "sm",
                        variant: "outline",
                        disabled: model.loadingOlder,
                        onPress: Msg.PressedLoadOlder(),
                      })
                        .class("self-start")
                        .children(
                          model.loadingOlder ? m(msg("Loading…")) : m(msg("Load older comments")),
                        )
                    : null,
                  activity.length === 0
                    ? h.p
                        .class("text-sm text-muted-foreground")
                        .children(m(msg("Nothing has happened here yet.")))
                    : null,
                  activity.map((entry) =>
                    entry.kind === "comment" ? comment(entry.comment) : event(entry.event),
                  ),
                ),
              ],
            ),
          ),

        detail.capabilities.comment
          ? h.div.class("pointer-events-none absolute inset-x-0 bottom-0 z-10 px-3").children(
              h.div.class(COMPOSER_SHELL_CLASS).children(
                h.form
                  .ref(CommentForm)
                  .attr("tabindex", "-1")
                  .class(
                    COMPOSER_HOST_CLASS,
                    "outline-none",
                    detail.commentAudiences === true && model.audience === "internal"
                      ? "bg-warning-surface"
                      : "",
                  )
                  .on("submit", Msg.PressedSubmitComment())
                  .children(
                    Textarea(h, { appearance: "comment" })
                      .attr("dir", markdownProseDirection(model.commentDraft))
                      .attr("rows", "2")
                      .attr("aria-label", m(msg("Add a comment")))
                      .attr(
                        "placeholder",
                        access.comment
                          ? m(msg("Leave a comment"))
                          : (access.blocked ?? m(msg("You cannot comment here."))),
                      )
                      .disabled(!access.comment || pending === "comment")
                      .onMount(RefocusCommentBox({ posting: pending === "comment" }))
                      .value(model.commentDraft)
                      .on("input", ({ value }) => Msg.UpdatedCommentDraft({ value }))
                      .on("keydown", ({ key, meta, ctrl, shift, alt, composing, repeat }) =>
                        key === "Enter" && (meta || ctrl) && !shift && !alt && !composing && !repeat
                          ? Msg.PressedSubmitComment()
                          : undefined,
                      ),
                    h.div
                      .class("flex flex-wrap items-center justify-end gap-2 px-2.5 pb-2.5")
                      .children(
                        detail.commentAudiences === true
                          ? Menu.Root(h, {
                              key: "comment-audience",
                              props: {
                                open: model.audienceMenuOpen,
                                items: [
                                  { value: "internal", label: m(msg("Internal note")) },
                                  { value: "public", label: m(msg("Reply to customer")) },
                                ].map((item) => ({
                                  ...item,
                                  checked: item.value === model.audience,
                                })),
                                side: "top",
                                align: "start",
                              },
                              onEmit: Menu.events(h, {
                                onOpen: () => Msg.ToggledAudienceMenu({ open: true }),
                                onClose: () => Msg.ToggledAudienceMenu({ open: false }),
                                onPick: (audience) => Msg.PickedAudience({ audience }),
                              }),
                              view: (menu) =>
                                h.div.class("mr-auto contents").children(
                                  Button(h, {
                                    size: "xs",
                                    variant: "ghost",
                                    disabled: !access.comment || pending === "comment",
                                    element: menu.trigger({ element: h.button }),
                                  })
                                    .class("mr-auto")
                                    .attr("type", "button")
                                    .children(
                                      model.audience === "internal"
                                        ? m(msg("Internal note"))
                                        : m(msg("Reply to customer")),
                                      LucideIcon(h, ChevronDown, { size: 12 }),
                                    ),
                                  Menu.Popup(h, menu).children(
                                    menu.radioGroup(h.div).children(
                                      (["internal", "public"] as const).map((value) =>
                                        Menu.RadioItem(h, menu, { value, closeOnClick: true })
                                          .key(value)
                                          .children(
                                            value === "internal"
                                              ? m(msg("Internal note"))
                                              : m(msg("Reply to customer")),
                                          ),
                                      ),
                                    ),
                                  ),
                                ),
                            })
                          : null,
                        // apps/web IssueCommentComposer's send button: muted until it can post.
                        h.button
                          .attr("type", "submit")
                          .attr("disabled", canSubmit ? undefined : "")
                          .class(
                            "flex size-8 items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-message-action/24 enabled:inset-shadow-control-highlight hover:scale-105 hover:bg-message-action-hover active:shadow-none active:inset-shadow-control-pressed disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none",
                          )
                          .attr(
                            "aria-label",
                            pending === "comment"
                              ? m(msg("Posting comment"))
                              : m(msg({ context: "verb, posts the comment" })`Comment`),
                          )
                          .children(
                            pending === "comment"
                              ? Spinner(h)
                              : LucideIcon(h, ArrowUp, { size: 16 }),
                          ),
                      ),
                  ),
              ),
              h.div.attr("aria-hidden", "true").class("h-4 sm:h-5"),
            )
          : null,
        model.threadPicker === null
          ? null
          : ThreadLinkPickerDialog(h, {
              title: m(msg("Link issue to a thread")),
              environmentId: h.props.reference.environmentId,
              target: { _tag: "Issue", key: issueKey },
              linking: model.threadPicker.linking,
              onClose: () => IssueDetailPanelMessage.ClosedThreadPicker(),
              onLink: (threadId) => IssueDetailPanelMessage.PickedThread({ threadId }),
              m,
            }),
      );
      // apps/web's issue markdown takes the issue's environment: its models chip.
      return MarkdownMentionScope(h, {
        key: "markdown-models",
        props: { environmentId: h.props.reference.environmentId },
        slots: { content },
      });
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(GetIssue.layer, GetIssueLinkedThreads.layer, SearchIssueAssignees.layer),
    ),
    Component.provide(ReloadIssue.layer),
    Component.provide(LoadOlderComments.layer),
    Component.provide(WriteIssue.layer),
    Component.provide(LoadIssueCandidates.layer),
    Component.provide(LinkIssueToThread.layer),
    Component.provide(CopyToClipboard.layer),
    Component.provide(CopyReference.layer),
  );
