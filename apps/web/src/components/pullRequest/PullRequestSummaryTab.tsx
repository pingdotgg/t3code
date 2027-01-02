import { pullRequestCommentPreview } from "./pullRequestMarkdown.logic";
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import { holdLinkedNodeInView, holdScrollTop } from "./holdLinkedNodeInView";
import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { workflowRunsAboutPullRequest } from "@t3tools/client-runtime/workflows";
import { useAtomCommand } from "~/state/use-atom-command";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type PullRequestComment,
  type PullRequestDetailView,
  type PullRequestRef,
  type PullRequestConversationThread,
  pullRequestConversationThreads,
} from "@t3tools/contracts/pullRequest";
import {
  ArrowDownUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  HammerIcon,
  ListFilterIcon,
  MessageSquarePlusIcon,
  TagIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages, Var, plural, part, select, type Msg } from "gt-react";
import {
  memo,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createStore, useStore, type StoreApi } from "zustand";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { type MessageResolver } from "~/i18n/messages";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { LRUCache } from "~/lib/lruCache";
import { useOpenLink } from "~/browser/useOpenLink";
import { RelativeTime } from "~/components/RelativeTime";
import { useClientSettings } from "~/hooks/useSettings";
import { formatFullTimestamp } from "~/timestampFormat";

import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { PullRequestEditButton } from "./PullRequestEditButton";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  PullRequestActorLabel,
  PullRequestCheckStatusIcon,
  pullRequestCheckStatusLabel,
  PullRequestLabelChip,
  PullRequestReviewDecisionGlyph,
  PullRequestReviewOutcomeBadge,
  pullRequestReviewOutcomeLabel,
  PullRequestReviewOutcomeAvatarBadge,
  pullRequestReviewOutcomeRingClassName,
  pullRequestReviewOutcomeStaleLabel,
} from "./pullRequestPresentation";
import { PullRequestLabelPicker } from "./PullRequestLabelPicker";
import { PullRequestReviewerPicker } from "./PullRequestReviewerPicker";
import { PullRequestActivityUnavailableState } from "./PullRequestActivityUnavailableState";
import {
  filterPullRequestConversationItems,
  latestPullRequestReviewOutcomes,
  orderPullRequestComments,
  pagePullRequestConversationItems,
  PULL_REQUEST_COMMENT_ORDER_STORAGE_KEY,
  PullRequestCommentOrderSchema,
  pullRequestConversationItemComments,
  pullRequestConversationItems,
  pullRequestFindingKey,
  pullRequestReviewOutcome,
  isPullRequestConflict,
  readableFailure,
  visibleBody,
  type PullRequestChatSubject,
  type PullRequestCodeReveal,
  type PullRequestConversationItem,
  type PullRequestFinding,
} from "./pullRequestDetail.logic";
import {
  canEditPullRequestChangeRequest,
  canEditPullRequestComment,
  descriptionDraftInForce,
  settleDescriptionSave,
  startDescriptionSave,
  type DescriptionDraft,
} from "@t3tools/client-runtime/pull-request-editing";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { PullRequestCommentBody } from "./PullRequestCommentBody";
import { PullRequestMoreReplies } from "./PullRequestMoreReplies";
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";
import {
  type PullRequestCompletionScope,
  pullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";
import { PullRequestReactionBar } from "./PullRequestReactions";
import { isGitLabApprovalWithdrawal } from "@t3tools/client-runtime/pull-request-activity-filter";
import { canReactPullRequestComment } from "@t3tools/client-runtime/pull-request-reactions";
import { reviewThreadDiffFocus } from "@t3tools/client-runtime/review-guide-tour";
import { PullRequestResolveThreadButton } from "./PullRequestResolveThreadButton";
import { PullRequestConversationGhost } from "./PullRequestGhosts";
import { sectionCollapseAnchorScrollTop } from "./pullRequestSummaryScroll.logic";

import { changeRequestTermKind } from "./changeRequestTerm";
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout";

const SAVE_FAILURE_HINT = msg("The host refused the change. Refresh and try again.");

function reviewerKey(login: string): string {
  return login.toLowerCase();
}

function CommentIdentity({
  comment,
  detail,
  threadRef,
}: {
  comment: PullRequestComment;
  detail: PullRequestDetailView;
  threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const openLink = useOpenLink(threadRef);
  const url = comment.url;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const actor = comment.author;
  const profileUrl = actor
    ? sourceControlClients.get(detail.provider).authorProfileUrl(actor, detail.url)
    : null;
  return (
    <h2 className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
      <PullRequestActorLabel
        actor={actor}
        profileUrl={profileUrl}
        threadRef={threadRef}
        className="max-w-full"
      />
      <SharedTooltipTrigger
        render={
          url ? (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-muted-foreground hover:text-foreground hover:underline"
              onClick={(event) => {
                event.preventDefault();
                void openLink(url, { event }).catch(console.error);
              }}
            />
          ) : (
            <span className="text-muted-foreground" />
          )
        }
        label={
          <>
            {formatFullTimestamp(comment.createdAt, timestampFormat)}
            {url ? ` · ${gt`Open comment on host`}` : ""}
          </>
        }
      >
        <time dateTime={comment.createdAt}>
          <RelativeTime timestamp={comment.createdAt} />
        </time>
      </SharedTooltipTrigger>
    </h2>
  );
}

type OpenFile = (path: string, at?: PullRequestCodeReveal["at"]) => void;

function CommentLocation({
  comment,
  thread,
  onOpenFile,
}: {
  comment: PullRequestComment;
  thread: PullRequestConversationThread | undefined;
  onOpenFile: OpenFile | undefined;
}) {
  const gt = useGT();
  const path = thread?.path ?? comment.path;
  if (!path) return null;
  const label = `${path}${thread?.line ? `:${thread.line}` : ""}`;
  return (
    <div className="mt-2 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <SharedTooltipTrigger
        render={
          onOpenFile ? (
            <InlineButton
              tone="muted"
              className="min-w-0 shrink"
              aria-label={gt`Open ${{ path: label }} in Code`}
              onClick={() => onOpenFile(path, thread && reviewThreadDiffFocus(thread))}
            />
          ) : (
            <span className="flex min-w-0" />
          )
        }
        label={label}
      >
        <span className="truncate font-mono font-normal">{label}</span>
      </SharedTooltipTrigger>
      {thread?.isOutdated ? (
        <span className="shrink-0">
          <T context="review thread state">Outdated</T>
        </span>
      ) : null}
    </div>
  );
}

const REVIEW_STATE_LABELS: Partial<Record<string, string | Msg>> = {
  commented: msg({ context: "review state" })`Commented`,
  pending: msg({ context: "review state" })`Pending`,
};

function reviewStateLabel(state: string, resolve: MessageResolver): string {
  const known = REVIEW_STATE_LABELS[state.trim().toLowerCase()];
  if (known) return resolve(known);
  const words = state.toLowerCase().replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface CommentEdit {
  readonly viewKey: string;
  readonly commentId: string;
  readonly draft: string | null;
}

interface CommentEditing {
  readonly viewKey: string;
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  readonly completionScope: PullRequestCompletionScope | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly canEdit: (comment: PullRequestComment) => boolean;
  readonly edit: StoreApi<CommentEdit | null>;
  readonly saving: boolean;
  readonly onSave: (comment: PullRequestComment, body: string) => void;
}

function CommentBody({
  comment,
  editing,
  className,
}: {
  comment: PullRequestComment;
  editing: CommentEditing;
  className?: string | undefined;
}) {
  const gt = useGT();
  const edit = useStore(editing.edit, (current) =>
    current?.viewKey === editing.viewKey && current.commentId === comment.id ? current : null,
  );
  if (edit) {
    return (
      <PullRequestMarkdownEditor
        className={className}
        value={edit.draft ?? comment.body}
        onDraftChange={(draft) =>
          editing.edit.setState({ ...edit, draft: draft === comment.body ? null : draft })
        }
        cwd={editing.cwd}
        environmentId={editing.environmentId}
        completionScope={editing.completionScope}
        threadRef={editing.threadRef}
        label={gt`Edit comment`}
        saving={editing.saving}
        onSave={(body) => editing.onSave(comment, body)}
        onCancel={() => editing.edit.setState(null)}
      />
    );
  }
  return (
    <div className={cn("flex items-start gap-1", className)}>
      <PullRequestCommentBody
        key={comment.id}
        expandedKey={`${editing.viewKey}:${comment.id}`}
        className="min-w-0 flex-1"
        text={comment.body}
        cwd={editing.cwd}
        environmentId={editing.environmentId}
        threadRef={editing.threadRef}
      />
      {editing.canEdit(comment) ? (
        <PullRequestEditButton
          aria-label={gt`Edit comment`}
          onClick={() =>
            editing.edit.setState({ viewKey: editing.viewKey, commentId: comment.id, draft: null })
          }
        />
      ) : null}
    </div>
  );
}

/**
 * What Add to chat hands over for a remark: a remark on a line goes as its whole conversation,
 * the way fixing one does. Null when there are no words in it to talk about.
 */
function chatSubject(
  comment: PullRequestComment,
  thread: PullRequestConversationThread | undefined,
): PullRequestChatSubject | null {
  // An overview thread has no line to attach, so it goes as its opening remark, as fixing it does.
  if (thread !== undefined && thread.path !== null) {
    return thread.comments.some((entry) => visibleBody(entry.body) !== null)
      ? { kind: "thread", thread }
      : null;
  }
  return visibleBody(comment.body) === null ? null : { kind: "comment", comment };
}

function AddToChatButton({ onClick }: { onClick: () => void }) {
  return (
    <Button size="xs" variant="ghost" className="shrink-0" onClick={onClick}>
      {/* Wrapped like Fix's label so both sit on the header's baseline. */}
      <span className="inline-flex items-baseline gap-1">
        <MessageSquarePlusIcon className="size-3 self-center" />
        <span>
          <T>Add to chat</T>
        </span>
      </span>
    </Button>
  );
}

// Right-panel tabs unmount when switched away, so an opened card outlives the component.
const openConversations = new LRUCache<boolean>(256, 64 * 1024);

function CollapsedComment({
  comment,
  editing,
  label,
  body,
  reactionBar,
  resolveButton,
  detail,
  thread,
  replyCount = 0,
  replies = null,
  moreReplies = null,
  onAddToChat,
  onOpenFile,
  openKey,
}: {
  comment: PullRequestComment;
  editing: CommentEditing;
  label: string;
  body: string | null;
  reactionBar: ReactNode;
  resolveButton: ReactNode;
  detail: PullRequestDetailView;
  thread: PullRequestConversationThread | undefined;
  replyCount?: number;
  replies?: ReactNode;
  moreReplies?: ReactNode;
  onAddToChat?: (() => void) | undefined;
  onOpenFile: OpenFile | undefined;
  openKey: string;
}) {
  const gt = useGT();
  const [open, setOpenState] = useState(() => openConversations.get(openKey) ?? false);
  const setOpen = (next: boolean) => {
    openConversations.set(openKey, next, 8 + openKey.length * 2);
    setOpenState(next);
  };
  const statusTriggerRef = useRef<HTMLButtonElement>(null);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <article className="group rounded-lg border border-border/60 [contain-intrinsic-block-size:44px] [content-visibility:auto]">
        <div className="p-3">
          <div className="flex flex-wrap items-baseline gap-2">
            <CommentIdentity comment={comment} detail={detail} threadRef={editing.threadRef} />
            {replyCount > 0 ? (
              <span className="shrink-0 py-1 text-xs text-muted-foreground">
                {gt`${plural(
                  { count: replyCount },
                  {
                    one: part`${{ count: replyCount }} reply`,
                    other: part`${{ count: replyCount }} replies`,
                  },
                )}`}
              </span>
            ) : null}
            {/* Collapsed, the status label already says "Resolved". It goes before the
                trigger so opening doesn't shift the trigger out from under the cursor. */}
            {open ? resolveButton : null}
            <CollapsibleTrigger
              ref={statusTriggerRef}
              className="flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {label}
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3.5 transition-transform", open && "rotate-180")}
              />
            </CollapsibleTrigger>
            {onAddToChat ? <AddToChatButton onClick={onAddToChat} /> : null}
            {reactionBar}
          </div>
          <CommentLocation comment={comment} thread={thread} onOpenFile={onOpenFile} />
          {!open && body ? (
            <CollapsibleTrigger
              dir={markdownProseDirection(body)}
              className="mt-2 block w-full truncate text-start text-xs text-muted-foreground hover:text-foreground"
              onClick={() => statusTriggerRef.current?.focus({ preventScroll: true })}
            >
              {pullRequestCommentPreview(body, detail.provider)}
            </CollapsibleTrigger>
          ) : null}
        </div>
        <CollapsiblePanel>
          {open ? (
            <div className="px-3 pb-3">
              {body === null && !editing.canEdit(comment) ? null : (
                <CommentBody className="mt-2" comment={comment} editing={editing} />
              )}
              {replies ? <div className="mt-3">{replies}</div> : null}
            </div>
          ) : null}
        </CollapsiblePanel>
        {moreReplies ? <div className="px-3 pb-3">{moreReplies}</div> : null}
      </article>
    </Collapsible>
  );
}

export function PullRequestMetaRow({
  icon,
  label,
  children,
}: {
  icon: ReactNode;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-7 min-w-0 grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 text-xs sm:min-h-6">
      <span className="flex items-center gap-1.5 text-muted-foreground">
        {icon}
        {label}
      </span>
      <span className="min-w-0 text-foreground">{children}</span>
    </div>
  );
}

// Right-panel tabs unmount when switched away, so section open state outlives the component.
const openSections = new LRUCache<boolean>(256, 64 * 1024);

export function PullRequestSection({
  title,
  name,
  openKey,
  defaultOpen = true,
  keepMounted = false,
  revealCount = 0,
  actions,
  children,
}: {
  title: string;
  /** Stable key for links that reveal this section, since the title is translated. */
  name?: string;
  openKey?: string;
  defaultOpen?: boolean;
  keepMounted?: boolean;
  /** Reopens the section each time a link reveals it. */
  revealCount?: number;
  actions?: ReactNode;
  children: ReactNode;
}) {
  // A reveal opens at once: the opening animation would move what was just scrolled to.
  const [open, setOpen] = useState<boolean | "revealed">(() =>
    openKey === undefined ? defaultOpen : (openSections.get(openKey) ?? defaultOpen),
  );
  const [seenRevealCount, setSeenRevealCount] = useState(0);
  if (revealCount !== seenRevealCount) {
    setSeenRevealCount(revealCount);
    if (revealCount > seenRevealCount) {
      if (openKey !== undefined) openSections.set(openKey, true, 8 + openKey.length * 2);
      setOpen("revealed");
    }
  }
  const headingRef = useRef<HTMLDivElement>(null);
  const setOpenWithScrollAnchor = (nextOpen: boolean) => {
    if (!nextOpen) {
      const heading = headingRef.current;
      const section = heading?.closest<HTMLElement>("[data-pull-request-summary-section]");
      const scroller = heading?.closest<HTMLElement>("[data-pull-request-summary-scroll]");
      if (heading && section && scroller) {
        const target = sectionCollapseAnchorScrollTop({
          scrollTop: scroller.scrollTop,
          viewportTop: scroller.getBoundingClientRect().top,
          sectionTop: section.getBoundingClientRect().top,
          headingTop: heading.getBoundingClientRect().top,
        });
        // Adjust before paint to keep the collapsed heading in place.
        if (target !== null) scroller.scrollTop = target;
      }
    }
    if (openKey !== undefined) openSections.set(openKey, nextOpen, 8 + openKey.length * 2);
    setOpen(nextOpen);
  };
  return (
    <Collapsible
      open={open !== false}
      onOpenChange={setOpenWithScrollAnchor}
      render={<section aria-label={title} />}
      data-pull-request-summary-section={name ?? ""}
    >
      <div
        ref={headingRef}
        className="group sticky top-0 z-10 flex w-full items-center bg-background pr-4"
      >
        <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-1.5 px-4 py-3 text-left text-xs font-medium text-muted-foreground hover:text-foreground">
          <span>{title}</span>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 text-muted-foreground/60 transition-transform",
              open && "rotate-90",
            )}
          />
        </CollapsibleTrigger>
        {actions}
      </div>
      <CollapsiblePanel keepMounted={keepMounted} animate={open !== "revealed"}>
        <div className="px-4 pb-4">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

const COMMENT_PAGE = 10;

interface SummaryView {
  readonly shown: number;
  readonly scrollTop: number;
}
// Session-only: switching right-panel tabs unmounts the Summary, which comes back as it was left.
const summaryViewByScopeKey = new Map<string, SummaryView>();

const COMMENT_FILTER_STORAGE_KEY = "t3code:pull-request-comment-filter:v1";
const CommentFilterSchema = Schema.Struct({ bots: Schema.Boolean, resolved: Schema.Boolean });
const DEFAULT_COMMENT_FILTER: typeof CommentFilterSchema.Type = { bots: false, resolved: false };

// Memoized: it renders every comment, and the panel re-renders on each query state change.
export const PullRequestSummaryTab = memo(function PullRequestSummaryTab({
  revealUrl,
  onRevealSettled,
  scrollerRef,
  environmentId,
  threadRef,
  reference,
  detail,
  observedAt,
  activityPending,
  checksStale = false,
  activityError,
  pendingFinding,
  fixFindingLabel: requestedFixFindingLabel,
  fixCheckLabel: requestedFixCheckLabel,
  onFixFinding,
  onAddToChat,
  onOpenFile,
  onRefresh,
  onRefreshChecks = onRefresh,
}: {
  /** A clicked link to scroll to, until onRevealSettled reports it shown. */
  revealUrl?: string | undefined;
  onRevealSettled?: ((revealUrl: string) => void) | undefined;
  scrollerRef: (node: HTMLDivElement | null) => void;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  reference: PullRequestRef;
  detail: PullRequestDetailView;
  /** When the detail was last read; the detail itself keeps its older stamp across refreshes. */
  observedAt: number | undefined;
  activityPending: boolean;
  checksStale?: boolean;
  activityError: string | null;
  pendingFinding?: string | null;
  fixFindingLabel?: string;
  fixCheckLabel?: string;
  onFixFinding?: (finding: PullRequestFinding) => void;
  /** Absent where there is no composer beside the panel to add a remark to. */
  onAddToChat?: (subject: PullRequestChatSubject) => void;
  /** Absent where the host serves no diff, so there is no Code tab to open. */
  onOpenFile?: OpenFile;
  onRefresh: () => void;
  onRefreshChecks?: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const fixFindingLabel = requestedFixFindingLabel ?? gt`Fix in a thread`;
  const fixCheckLabel =
    requestedFixCheckLabel ?? gt({ context: "verb, fix a review finding" })`Fix`;
  const terminology = sourceControlClients.get(detail.provider).changeRequest;
  const viewKey = `${environmentId}:${detail.url}`;
  const rememberView = (patch: Partial<SummaryView>) => {
    const view = summaryViewByScopeKey.get(viewKey) ?? {
      shown: COMMENT_PAGE,
      scrollTop: 0,
    };
    summaryViewByScopeKey.set(viewKey, { ...view, ...patch });
  };
  const [shown, setShownState] = useState(() => ({
    url: detail.url,
    count: summaryViewByScopeKey.get(viewKey)?.shown ?? COMMENT_PAGE,
  }));
  const setShown = (next: { url: string; count: number }) => {
    setShownState(next);
    rememberView({ shown: next.count });
  };
  const shownConversations = shown.url === detail.url ? shown.count : COMMENT_PAGE;
  const [commentFilter, setCommentFilter] = useLocalStorage(
    COMMENT_FILTER_STORAGE_KEY,
    DEFAULT_COMMENT_FILTER,
    CommentFilterSchema,
  );
  const items = pullRequestConversationItems(
    detail.comments,
    pullRequestConversationThreads(detail),
  );
  const filteredItems = filterPullRequestConversationItems(items, commentFilter, detail.provider);
  const commentCount = items.reduce(
    (count, item) => count + pullRequestConversationItemComments(item).length,
    0,
  );
  const filteredOutCount =
    commentCount -
    filteredItems.reduce(
      (count, item) => count + pullRequestConversationItemComments(item).length,
      0,
    );
  const { shown: recentItems, hidden: hiddenConversationCount } = pagePullRequestConversationItems(
    filteredItems,
    shownConversations,
  );
  const [commentOrder, setCommentOrder] = useLocalStorage(
    PULL_REQUEST_COMMENT_ORDER_STORAGE_KEY,
    "newest",
    PullRequestCommentOrderSchema,
  );
  const visibleItems = orderPullRequestComments(recentItems, commentOrder);
  const showOldestCommentsButton =
    hiddenConversationCount > 0 ? (
      <Button
        size="sm"
        variant="outline"
        className="w-full"
        onClick={() => setShown({ url: detail.url, count: shownConversations + COMMENT_PAGE })}
      >
        {gt`${plural(
          { count: hiddenConversationCount },
          {
            one: part`Show ${{ shown: Math.min(hiddenConversationCount, COMMENT_PAGE) }} older conversation (${{ count: hiddenConversationCount }} hidden)`,
            other: part`Show ${{ shown: Math.min(hiddenConversationCount, COMMENT_PAGE) }} older conversations (${{ count: hiddenConversationCount }} hidden)`,
          },
        )}`}
      </Button>
    ) : null;
  // Verdicts outside the visible comment window still count.
  const reviewOutcomes = latestPullRequestReviewOutcomes(detail);
  // Host login casing varies; normalize to preserve verdicts and deduplicate reviewers.
  const outcomeByLogin = new Map(
    reviewOutcomes.flatMap((entry) =>
      entry.actor ? [[reviewerKey(entry.actor.login), entry] as const] : [],
    ),
  );
  // Hosts remove reviewed actors from requests; include submitted verdicts.
  const reviewerEntries = [
    ...detail.reviewers.map((actor) => ({
      key: actor.login,
      actor,
      outcome: outcomeByLogin.get(reviewerKey(actor.login))?.outcome ?? null,
      stale: outcomeByLogin.get(reviewerKey(actor.login))?.stale ?? false,
    })),
    ...reviewOutcomes
      .filter(
        (entry) =>
          !detail.reviewers.some(
            (actor) =>
              entry.actor !== null && reviewerKey(actor.login) === reviewerKey(entry.actor.login),
          ),
      )
      .map((entry) => ({
        key: entry.key,
        actor: entry.actor,
        outcome: entry.outcome,
        stale: entry.stale,
      })),
  ];

  const openLink = useOpenLink(threadRef);
  const openCheck = (url: string) => {
    void openLink(url).catch((error: unknown) => {
      console.error(error);
      toastManager.add({ type: "error", title: resolve(msg("Unable to open check details")) });
    });
  };

  const update = useAtomCommand(pullRequestEnvironment.update, { reportFailure: false });
  const updateComment = useAtomCommand(pullRequestEnvironment.updateComment, {
    reportFailure: false,
  });
  const canUpdate = useAtomValue(pullRequestEnvironment.update.permissionAtom(environmentId));
  const canEditDescription = canUpdate && canEditPullRequestChangeRequest(detail);
  // The editor keeps the body it opened from, so a failed save cannot reset what was typed.
  // `changed` marks a save the host refused because the description changed elsewhere, with the
  // read it was based on; the draft is saved again only once the user picks it over the newer one.
  const [bodyScope, setBodyScope] = useState<{
    readonly url: string;
    readonly body: string;
    readonly expectedBody: string;
    readonly changed?: { readonly observedAt: number | undefined } | undefined;
    readonly discarded?: number;
  } | null>(null);
  const [descriptionDraft, setDescriptionDraft] = useState<DescriptionDraft | null>(null);
  const descriptionDraftKept = descriptionDraftInForce(descriptionDraft, detail.url, observedAt);
  if (descriptionDraftKept !== descriptionDraft) setDescriptionDraft(descriptionDraftKept);
  const description = descriptionDraftKept?.body ?? detail.body;
  const descriptionSaving = (descriptionDraftKept?.saves ?? 0) > 0;
  const descriptionSavesRunning = useRef(0);
  // Paging unmounts the editor. Keep its draft here without rendering the whole list on each key.
  const [commentEdit] = useState(() => createStore<CommentEdit | null>(() => null));
  const [commentSaving, setCommentSaving] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  // An artifacts link only stays on Summary when there is no Artifacts tab.
  const location = parsePullRequestAnchor(revealUrl, false);
  const nextChecksReveal = location?.kind === "checks" ? 1 : 0;
  const nextDescriptionReveal = location?.kind === "summary" && location.anchor !== "top" ? 1 : 0;
  const [reveals, setReveals] = useState(() => ({
    viewKey,
    seenRevealUrl: revealUrl,
    checks: nextChecksReveal,
    description: nextDescriptionReveal,
  }));
  const currentReveals =
    reveals.viewKey !== viewKey
      ? {
          viewKey,
          seenRevealUrl: revealUrl,
          checks: nextChecksReveal,
          description: nextDescriptionReveal,
        }
      : reveals.seenRevealUrl !== revealUrl
        ? {
            viewKey,
            seenRevealUrl: revealUrl,
            checks: reveals.checks + nextChecksReveal,
            description: reveals.description + nextDescriptionReveal,
          }
        : reveals;
  if (currentReveals !== reveals) setReveals(currentReveals);
  const checksReveals = currentReveals.checks;
  const descriptionReveals = currentReveals.description;
  const stopHolding = useRef<(() => void) | null>(null);
  // A restore clamped by content still loading must not overwrite the saved position.
  const restoringScroll = useRef(false);
  const revealSummary = useEffectEvent(() => {
    const root = scrollRef.current;
    if (revealUrl === undefined || !root) return;
    let target: HTMLElement | null | undefined;
    if (location?.kind === "checks") {
      target = root.querySelector<HTMLElement>('[data-pull-request-summary-section="checks"]');
    } else if (location?.kind === "summary") {
      if (location.anchor === "top") {
        stopHolding.current?.();
        root.scrollTop = 0;
        return onRevealSettled?.(revealUrl);
      }
      target = /^issue-\d+$/.test(location.anchor)
        ? root.querySelector<HTMLElement>("[data-pr-description]")
        : [...root.querySelectorAll<HTMLElement>("[id]")].find(
            (node) => node.id === location.anchor || node.id === `user-content-${location.anchor}`,
          );
    }
    // A heading may still be rendering; the link stays pending until it appears.
    if (!target) return;
    stopHolding.current?.();
    const heading = target.hasAttribute("data-pull-request-summary-section")
      ? null
      : target.closest("[data-pull-request-summary-section]")?.firstElementChild;
    stopHolding.current = holdLinkedNodeInView(
      target,
      root,
      () => (heading?.getBoundingClientRect().height ?? 0) + (heading ? 8 : 0),
    );
    onRevealSettled?.(revealUrl);
  });
  const editingDescription = bodyScope?.url === detail.url;
  const descriptionChanged = editingDescription ? bodyScope.changed : undefined;
  // Both choices act on the newer description, so they wait for the refresh that reads it.
  const changedDescriptionRead =
    descriptionChanged !== undefined &&
    (detail.observedAt === undefined || detail.observedAt !== descriptionChanged.observedAt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to a linked section, description or heading once it renders
  useEffect(() => {
    revealSummary();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- retries once the description markdown renders, including after its editor closes
  }, [revealUrl, description, checksReveals, descriptionReveals, editingDescription]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts a remounted Summary back at the scroll position it left, before paint
  useLayoutEffect(() => {
    const scrollTop = summaryViewByScopeKey.get(viewKey)?.scrollTop ?? 0;
    if (!scrollRef.current || scrollTop === 0) return;
    restoringScroll.current = true;
    stopHolding.current = holdScrollTop(scrollRef.current, scrollTop, () => {
      restoringScroll.current = false;
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- restores once per mount
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the hold observes DOM outside React and must end with the tab
  useEffect(() => () => stopHolding.current?.(), []);
  // Checkbox ticks and the editor share one draft, so each starts from the other's latest body.
  const saveDescription = async (body: string) => {
    const key = detail.url;
    // The shown detail keeps its older stamp across refreshes; the draft must use the live one.
    setDescriptionDraft((draft) =>
      startDescriptionSave(draft, { url: detail.url, observedAt }, body),
    );
    descriptionSavesRunning.current += 1;
    const result = await update({
      environmentId,
      input: {
        ...reference,
        body,
        expectedBody: bodyScope?.url === detail.url ? bodyScope.expectedBody : description,
      },
    });
    descriptionSavesRunning.current -= 1;
    const saved = result._tag === "Success";
    setDescriptionDraft((draft) => settleDescriptionSave(draft, key, saved));
    const failure = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
    const conflict = failure !== null && isPullRequestConflict(failure);
    if (conflict && bodyScope?.url === key) {
      setBodyScope({ ...bodyScope, body, changed: { observedAt: detail.observedAt } });
    } else if (failure !== null) {
      toastManager.add({
        type: "error",
        title: resolve(msg("Could not save the description")),
        description: readableFailure(failure, resolve(SAVE_FAILURE_HINT)),
      });
    }
    // The server may still hold the description it read before the edit elsewhere, so a
    // conflict reads past it, as the checks' refresh does.
    if (conflict) onRefreshChecks();
    else if (descriptionSavesRunning.current === 0) onRefresh();
    return saved;
  };
  const saveBody = async (body: string) => {
    if (descriptionSaving) return;
    const savedPullRequestUrl = detail.url;
    if (await saveDescription(body)) {
      setBodyScope((current) => (current?.url === savedPullRequestUrl ? null : current));
    }
  };
  const toggleTask = ({ markerOffset, checked }: { markerOffset: number; checked: boolean }) => {
    const body = setMarkdownTaskChecked(description, markerOffset, checked);
    if (body !== description) void saveDescription(body);
  };

  const completionScope = pullRequestCompletionScope(detail, environmentId, reference);
  const commentEditing: CommentEditing = {
    viewKey,
    cwd: detail.workspaceRoot,
    environmentId,
    completionScope,
    threadRef,
    canEdit: (comment) => canEditPullRequestComment(detail, comment),
    edit: commentEdit,
    saving: commentSaving,
    onSave: async (comment, body) => {
      if (commentSaving || comment.kind === "review") return;
      const savingEdit = commentEdit.getState();
      setCommentSaving(true);
      const result = await updateComment({
        environmentId,
        input: { ...reference, commentId: comment.id, kind: comment.kind, body },
      });
      setCommentSaving(false);
      if (result._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: resolve(msg("Could not save the comment")),
          description: readableFailure(
            squashAtomCommandFailure(result),
            resolve(SAVE_FAILURE_HINT),
          ),
        });
        return;
      }
      if (commentEdit.getState() === savingEdit) commentEdit.setState(null);
      onRefresh();
    },
  };

  const reactionBarFor = (comment: PullRequestComment) => (
    <PullRequestReactionBar
      className="ml-auto justify-end"
      reactions={comment.reactions ?? []}
      canReact={canReactPullRequestComment(detail, comment)}
      subjectId={comment.id}
      environmentId={environmentId}
      reference={reference}
      onRefresh={onRefresh}
    />
  );

  const resolveButtonFor = (thread: PullRequestConversationThread | undefined) =>
    thread === undefined ? null : (
      <PullRequestResolveThreadButton
        environmentId={environmentId}
        reference={reference}
        detail={detail}
        thread={thread}
        onRefresh={onRefresh}
      />
    );

  const renderCommentCard = (
    comment: PullRequestComment,
    thread: PullRequestConversationThread | undefined,
    { reply = false }: { reply?: boolean } = {},
  ) => {
    const body = visibleBody(comment.body);
    const outcome = pullRequestReviewOutcome(comment.reviewState);
    const finding: PullRequestFinding | null =
      reply ||
      (comment.kind !== "review" && comment.kind !== "review-comment") ||
      outcome === "approved"
        ? null
        : thread === undefined || thread.path === null
          ? body === null
            ? null
            : { kind: "comment", comment }
          : { kind: "thread", thread };
    // A reply goes with its conversation, from the card that heads it.
    const chat = reply ? null : chatSubject(comment, thread);
    return (
      <article
        key={`${detail.url}:${comment.id}`}
        className="group rounded-lg border border-border/60 bg-background [contain-intrinsic-block-size:160px] [content-visibility:auto]"
      >
        <div className="flex flex-wrap items-baseline gap-2 rounded-t-lg bg-muted/25 px-3 py-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-2 text-xs text-muted-foreground">
            <CommentIdentity comment={comment} detail={detail} threadRef={threadRef} />
            {outcome ? (
              <PullRequestReviewOutcomeBadge
                outcome={outcome}
                historical={comment.approvalConfirmed === false}
              />
            ) : comment.reviewState ? (
              <span>{reviewStateLabel(comment.reviewState, resolve)}</span>
            ) : null}
          </div>
          {onFixFinding && finding ? (
            <Button
              size="xs"
              variant="ghost"
              className="shrink-0"
              disabled={pendingFinding !== null && pendingFinding !== undefined}
              onClick={() => onFixFinding(finding)}
            >
              <span className="inline-flex items-baseline gap-1">
                <HammerIcon className="size-3 self-center" />
                <span>
                  {pendingFinding === pullRequestFindingKey(finding)
                    ? gt`Preparing...`
                    : fixFindingLabel}
                </span>
              </span>
            </Button>
          ) : null}
          {resolveButtonFor(thread)}
          {onAddToChat && chat !== null ? (
            <AddToChatButton onClick={() => onAddToChat(chat)} />
          ) : null}
          {reactionBarFor(comment)}
        </div>
        {reply ? null : (
          <div className="px-3">
            <CommentLocation comment={comment} thread={thread} onOpenFile={onOpenFile} />
          </div>
        )}
        {body === null && !canEditPullRequestComment(detail, comment) ? null : (
          <CommentBody className="px-3 py-3" comment={comment} editing={commentEditing} />
        )}
      </article>
    );
  };

  const renderItem = (item: PullRequestConversationItem) => {
    const comment = item.kind === "comment" ? item.comment : item.root;
    const thread = item.kind === "thread" ? item.thread : undefined;
    const replies =
      item.kind === "thread" && item.replies.length > 0 ? (
        <div className="ml-4 space-y-2 border-l-2 border-border/60 pl-3">
          {item.replies.map((reply) => renderCommentCard(reply, undefined, { reply: true }))}
        </div>
      ) : null;
    const moreReplies =
      item.kind === "thread" && item.hasMoreReplies ? (
        <PullRequestMoreReplies {...item} threadRef={threadRef} />
      ) : null;
    if (
      thread?.isResolved ||
      (pullRequestReviewOutcome(comment.reviewState) === "dismissed" &&
        !isGitLabApprovalWithdrawal(comment, detail.provider))
    ) {
      const chat = chatSubject(comment, thread);
      return (
        <CollapsedComment
          key={`${detail.url}:${item.kind}:${item.id}`}
          comment={comment}
          editing={commentEditing}
          detail={detail}
          thread={thread}
          label={
            thread?.isResolved
              ? gt({ context: "review thread state" })`Resolved`
              : gt`Review dismissed`
          }
          body={visibleBody(comment.body)}
          replyCount={item.kind === "thread" ? item.replies.length + item.moreReplies : 0}
          replies={replies}
          moreReplies={moreReplies}
          onAddToChat={onAddToChat && chat !== null ? () => onAddToChat(chat) : undefined}
          onOpenFile={onOpenFile}
          reactionBar={reactionBarFor(comment)}
          resolveButton={resolveButtonFor(thread)}
          openKey={`${commentEditing.viewKey}:${item.kind}:${item.id}`}
        />
      );
    }
    if (item.kind === "comment") return renderCommentCard(comment, undefined);
    return (
      <div key={`${detail.url}:thread:${item.id}`} className="space-y-2">
        {renderCommentCard(comment, thread)}
        {replies}
        {moreReplies}
      </div>
    );
  };

  return (
    <div
      ref={(node) => {
        scrollRef.current = node;
        scrollerRef(node);
      }}
      onScroll={(event) => {
        if (!restoringScroll.current) rememberView({ scrollTop: event.currentTarget.scrollTop });
      }}
      tabIndex={-1}
      data-workspace-focus-default
      className="h-full scroll-pt-10 overflow-y-auto outline-none"
      data-pull-request-summary-scroll
    >
      <section className="px-4 pt-2.5 pb-1">
        <div className="space-y-2">
          <PullRequestMetaRow icon={<UsersIcon className="size-3.5" />} label={gt`Reviewers`}>
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              {reviewerEntries.length === 0 && !detail.reviewDecision ? (
                <span className="text-muted-foreground">
                  {activityPending ? "…" : <T context="no reviewers">None</T>}
                </span>
              ) : reviewerEntries.length > 0 ? (
                <span className="flex items-center -space-x-1">
                  {reviewerEntries.map((entry) => {
                    const login = entry.actor?.login ?? "ghost";
                    const named =
                      entry.actor?.name && entry.actor.name !== login
                        ? `${entry.actor.name} (@${login})`
                        : login;
                    return (
                      <SharedTooltipTrigger
                        key={entry.key}
                        render={
                          <span
                            className={cn(
                              "relative rounded-full hover:z-10",
                              entry.outcome
                                ? pullRequestReviewOutcomeRingClassName(entry.outcome, entry.stale)
                                : undefined,
                            )}
                          />
                        }
                        label={
                          entry.outcome
                            ? `${named}: ${
                                entry.stale
                                  ? pullRequestReviewOutcomeStaleLabel(entry.outcome, resolve)
                                  : pullRequestReviewOutcomeLabel(entry.outcome, resolve)
                              }`
                            : named
                        }
                        side="bottom"
                      >
                        <PullRequestActorLabel
                          actor={entry.actor}
                          tooltip={false}
                          variant="avatar"
                        />
                        {entry.outcome ? (
                          <>
                            <PullRequestReviewOutcomeAvatarBadge
                              outcome={entry.outcome}
                              stale={entry.stale}
                            />
                            <span className="sr-only">
                              {entry.stale
                                ? pullRequestReviewOutcomeStaleLabel(entry.outcome, resolve)
                                : pullRequestReviewOutcomeLabel(entry.outcome, resolve)}
                            </span>
                          </>
                        ) : null}
                      </SharedTooltipTrigger>
                    );
                  })}
                </span>
              ) : null}
              {detail.reviewDecision ? (
                <PullRequestReviewDecisionGlyph decision={detail.reviewDecision} labeled />
              ) : null}
              {/* Azure DevOps accepts reviewers but cannot list candidates. */}
              {detail.capabilities.reviewers.request &&
              detail.capabilities.reviewers.listCandidates ? (
                <PullRequestReviewerPicker
                  searchable={detail.capabilities.reviewers.searchCandidates === true}
                  environmentId={environmentId}
                  reference={reference}
                  allowed={detail.viewerPermissions.requestReviewers}
                />
              ) : null}
            </span>
          </PullRequestMetaRow>
          {detail.labels.length > 0 || detail.capabilities.labels === true ? (
            <PullRequestMetaRow icon={<TagIcon className="size-3.5" />} label={gt`Labels`}>
              <span className="flex min-w-0 flex-wrap items-center gap-1">
                {detail.labels.length === 0 ? (
                  <span className="text-muted-foreground">
                    <T context="no labels">None</T>
                  </span>
                ) : (
                  detail.labels.map((label) => (
                    <PullRequestLabelChip
                      key={label.name}
                      label={label}
                      size="default"
                      className="max-w-48"
                      focusable
                    />
                  ))
                )}
                {detail.capabilities.labels === true ? (
                  <PullRequestLabelPicker
                    environmentId={environmentId}
                    reference={reference}
                    allowed={detail.viewerPermissions.labels !== false}
                  />
                ) : null}
              </span>
            </PullRequestMetaRow>
          ) : null}
        </div>
        <WorkflowRunsAbout item={workflowRunsAboutPullRequest(reference, detail.url)} />
      </section>

      <PullRequestSection
        key={`description:${detail.url}`}
        openKey={`${viewKey}:description`}
        title={gt`Description`}
        keepMounted
        revealCount={descriptionReveals}
      >
        <div className="group">
          {descriptionChanged ? (
            <Alert variant="warning" className="mb-2">
              <TriangleAlertIcon />
              <AlertDescription>
                {gt`This description changed elsewhere since you started editing. Your draft is kept below.`}
                {changedDescriptionRead ? (
                  <Collapsible>
                    <CollapsibleTrigger className="text-xs underline-offset-4 hover:underline">
                      {gt`Show the current description`}
                    </CollapsibleTrigger>
                    <CollapsiblePanel>
                      <PullRequestMarkdown
                        className="mt-1 rounded-md border p-2"
                        text={
                          description.trim().length > 0
                            ? description
                            : gt`_No description provided._`
                        }
                        cwd={detail.workspaceRoot}
                        environmentId={environmentId}
                        threadRef={threadRef}
                      />
                    </CollapsiblePanel>
                  </Collapsible>
                ) : null}
              </AlertDescription>
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!changedDescriptionRead}
                  onClick={() =>
                    setBodyScope({
                      url: detail.url,
                      body: description,
                      expectedBody: description,
                      discarded: (bodyScope?.discarded ?? 0) + 1,
                    })
                  }
                >
                  {gt`Discard my draft`}
                </Button>
                <Button
                  size="xs"
                  disabled={!changedDescriptionRead}
                  onClick={() =>
                    bodyScope &&
                    setBodyScope({ ...bodyScope, expectedBody: description, changed: undefined })
                  }
                >
                  {gt`Keep my draft`}
                </Button>
              </AlertAction>
            </Alert>
          ) : null}
          {editingDescription ? (
            <PullRequestMarkdownEditor
              key={bodyScope.discarded ?? 0}
              allowEmpty
              value={bodyScope.body}
              cwd={detail.workspaceRoot}
              environmentId={environmentId}
              completionScope={completionScope}
              threadRef={threadRef}
              label={gt`${select(
                { term: changeRequestTermKind(terminology) },
                {
                  mr: "Merge request",
                  cr: "Change request",
                  other: "Pull request",
                },
              )} description`}
              placeholder={gt`Describe this ${select(
                { term: changeRequestTermKind(terminology) },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )}`}
              saving={descriptionSaving}
              saveBlocked={descriptionChanged !== undefined}
              onSave={(body) => void saveBody(body)}
              onCancel={() => setBodyScope(null)}
            />
          ) : (
            <div className="flex items-start gap-1" data-pr-description>
              <PullRequestMarkdown
                className="min-w-0 flex-1"
                text={description.trim().length > 0 ? description : gt`_No description provided._`}
                cwd={detail.workspaceRoot}
                environmentId={environmentId}
                threadRef={threadRef}
                onTaskListChange={canEditDescription ? toggleTask : undefined}
              />
              {canEditDescription ? (
                <PullRequestEditButton
                  aria-label={gt`Edit description`}
                  onClick={() =>
                    setBodyScope({ url: detail.url, body: description, expectedBody: description })
                  }
                />
              ) : null}
            </div>
          )}
        </div>
      </PullRequestSection>

      <PullRequestSection
        key={`checks:${detail.url}`}
        openKey={`${viewKey}:checks`}
        title={gt({ context: "CI checks section" })`Checks`}
        name="checks"
        defaultOpen={false}
        revealCount={checksReveals}
      >
        {checksStale ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>
              <T>Check details are out of date.</T>
            </span>
            <Button size="xs" variant="ghost" onClick={onRefreshChecks}>
              <T context="verb, button">Refresh</T>
            </Button>
          </div>
        ) : detail.checks.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No checks reported.</T>
          </p>
        ) : (
          detail.checks.map(
            (
              check,
              index,
            ) => /* oxlint-disable react/no-array-index-key -- Check names and URLs can repeat; these status rows have no local state. */ {
                const finding = { kind: "check", check } as const;
                const failing = check.status === "failure" || check.status === "cancelled";
                return (
                  <div
                    key={`${index}:${check.name}:${check.url ?? ""}`}
                    className="group flex items-center gap-2 rounded-md pr-1 hover:bg-accent/60"
                  >
                    <button
                      type="button"
                      disabled={!check.url}
                      onClick={() => check.url && openCheck(check.url)}
                      className={cn(
                        "flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-2 text-left text-xs leading-5 [&>svg]:mt-0.5",
                        check.url ? "cursor-pointer" : "cursor-default",
                      )}
                    >
                      <PullRequestCheckStatusIcon status={check.status} />
                      <span className="min-w-0 flex-1 wrap-anywhere">{check.name}</span>
                      <span className="shrink-0 text-muted-foreground">
                        {pullRequestCheckStatusLabel(check, resolve)}
                      </span>
                    </button>
                    {onFixFinding && failing ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        className="shrink-0"
                        disabled={pendingFinding !== null && pendingFinding !== undefined}
                        onClick={() => onFixFinding(finding)}
                      >
                        <HammerIcon className="size-3" />
                        {pendingFinding === pullRequestFindingKey(finding)
                          ? gt`Preparing...`
                          : fixCheckLabel}
                      </Button>
                    ) : null}
                  </div>
                );
              } /* oxlint-enable react/no-array-index-key */,
          )
        )}
      </PullRequestSection>

      <PullRequestSection
        key={`comments:${detail.url}`}
        openKey={`${viewKey}:comments`}
        title={gt`Comments (${{ count: activityPending ? "…" : formatCount(detail.commentCount) }})`}
        actions={
          <div className="flex shrink-0 items-center gap-1">
            <Menu>
              <MenuTrigger
                render={<Button size="xs" variant="ghost-muted" />}
                aria-label={gt`Filter comments`}
              >
                <ListFilterIcon aria-hidden className="size-3" />
                {filteredOutCount > 0
                  ? gt`${plural(
                      { count: filteredOutCount },
                      {
                        one: part`${{ count: filteredOutCount }} hidden`,
                        other: part`${{ count: filteredOutCount }} hidden`,
                      },
                    )}`
                  : gt({ context: "noun, filter menu" })`Filter`}
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuGroup>
                  <MenuGroupLabel>
                    <T context="which comments to show">Show</T>
                  </MenuGroupLabel>
                  <MenuCheckboxItem
                    checked={commentFilter.bots}
                    closeOnClick={false}
                    onCheckedChange={(bots) => setCommentFilter((value) => ({ ...value, bots }))}
                  >
                    <T>Bot comments</T>
                  </MenuCheckboxItem>
                  <MenuCheckboxItem
                    checked={commentFilter.resolved}
                    closeOnClick={false}
                    onCheckedChange={(resolved) =>
                      setCommentFilter((value) => ({ ...value, resolved }))
                    }
                  >
                    <T>Resolved or dismissed</T>
                  </MenuCheckboxItem>
                </MenuGroup>
              </MenuPopup>
            </Menu>
            <Button
              size="xs"
              variant="ghost-muted"
              aria-label={
                commentOrder === "newest"
                  ? gt`Show oldest comments first`
                  : gt`Show newest comments first`
              }
              onClick={() => setCommentOrder(commentOrder === "newest" ? "oldest" : "newest")}
            >
              <ArrowDownUpIcon aria-hidden className="size-3" />
              {commentOrder === "newest" ? gt`Newest first` : gt`Oldest first`}
            </Button>
          </div>
        }
      >
        {activityPending ? (
          <PullRequestConversationGhost terminology={terminology} />
        ) : activityError ? (
          <PullRequestActivityUnavailableState
            compact
            error={activityError}
            term={changeRequestTermKind(terminology)}
            onRetry={onRefresh}
          />
        ) : (
          <>
            {detail.commentsTruncated ? (
              <p className="mb-2 rounded-md border border-warning/30 bg-warning-surface px-2 py-1.5 text-xs">
                {gt`${plural(
                  { count: commentCount },
                  {
                    one: part`This conversation is only partially loaded. ${{ count: commentCount }} comment is loaded; open it on the host to read the rest.`,
                    other: part`This conversation is only partially loaded. ${{ count: commentCount }} comments are loaded; open it on the host to read the rest.`,
                  },
                )}`}
              </p>
            ) : null}
            {items.length === 0 ? (
              <p className="py-2 text-xs text-muted-foreground">
                <T>No comments yet.</T>
              </p>
            ) : filteredItems.length === 0 ? (
              <p className="py-2 text-xs text-muted-foreground">
                {filteredOutCount === 1
                  ? gt`The only comment is hidden by the filter.`
                  : gt`${plural(
                      { count: filteredOutCount },
                      {
                        one: part`All ${{ count: filteredOutCount }} comments are hidden by the filter.`,
                        other: part`All ${{ count: filteredOutCount }} comments are hidden by the filter.`,
                      },
                    )}`}
              </p>
            ) : (
              <div className="space-y-3">
                {commentOrder === "oldest" ? showOldestCommentsButton : null}
                {visibleItems.map(renderItem)}
                {commentOrder === "newest" ? showOldestCommentsButton : null}
                {shownConversations > COMMENT_PAGE ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="w-full"
                    onClick={() => setShown({ url: detail.url, count: COMMENT_PAGE })}
                  >
                    <T>
                      Show only <Var>{COMMENT_PAGE}</Var> recent conversations
                    </T>
                  </Button>
                ) : null}
              </div>
            )}
          </>
        )}
      </PullRequestSection>
    </div>
  );
});
