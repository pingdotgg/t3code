import { usePullRequestReviewKey } from "./usePullRequestReviewKey";
import { Button } from "../ui/button";
import { CircleCheckIcon } from "lucide-react";
import { PullRequestMoreReplies } from "./PullRequestMoreReplies";
import type { PullRequestTimelineThread } from "./pullRequestDetail.logic";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
  resolvePullRequestReviewAnchor,
} from "@t3tools/shared/pullRequestAnchor";
import { holdLinkedNodeInView, holdScrollTop } from "./holdLinkedNodeInView";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { PendingReviewCommentCard, ReviewThreadCard } from "./PullRequestReviewAnnotation";
import { useReviewThreadActions } from "./useReviewThreadActions";
import { usePendingReviewComments, type PendingReviewComment } from "./pullRequestReviewStore";
import { PullRequestCommentActions } from "./PullRequestCommentActions";
import { useAtomCommand } from "~/state/use-atom-command";
import type {
  EnvironmentId,
  PullRequestActor,
  PullRequestComment,
  PullRequestDetailView,
  PullRequestRef,
  PullRequestReviewThread,
  PullRequestThreadComment,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  ChevronDownIcon,
  FileCode2Icon,
  GitCommitHorizontalIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var, plural, part, select } from "gt-react";

import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { RelativeTime } from "~/components/RelativeTime";

import { PullRequestEditButton } from "./PullRequestEditButton";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { toastManager } from "../ui/toast";
import {
  buildPullRequestTimeline,
  groupPullRequestTimelineConversations,
  pullRequestTimelineEventMatches,
  type PullRequestTimelineRow,
  isPullRequestVerdictStale,
  newestPullRequestCommitAt,
  pullRequestReviewOutcome,
  type PullRequestChatSubject,
  type PullRequestReviewOutcome,
  type PullRequestTimelineEvent,
} from "./pullRequestDetail.logic";
import {
  canEditPullRequestComment,
  groupPendingReviewComments,
} from "@t3tools/client-runtime/review-editing";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";
import { PullRequestReactionBar } from "./PullRequestReactions";
import { canReactPullRequestComment } from "@t3tools/client-runtime/review-reactions";
import { PullRequestResolveThreadButton } from "./PullRequestResolveThreadButton";
import {
  PullRequestActorAvatar,
  PullRequestDiffStat,
  PullRequestMetaLine,
  PullRequestReviewOutcomeIcon,
  pullRequestReviewOutcomeLabel,
  pullRequestReviewOutcomeStaleLabel,
  pullRequestReviewOutcomeToneClassName,
} from "./pullRequestPresentation";
import { PullRequestGlyph } from "./pullRequestIcons";
import {
  type PullRequestCompletionScope,
  pullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";
import { LegendList, type LegendListRef } from "@legendapp/list/react";

import { changeRequestTermKind, type ChangeRequestTermKind } from "./changeRequestTerm";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ReactionSurface {
  revealAnchor?: string | null;
  readonly canReact: (event: PullRequestTimelineEvent) => boolean;
  /** Absent where there is no composer beside the panel to add a remark to. */
  readonly onAddToChat?: ((comment: PullRequestComment) => void) | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly reference: PullRequestRef;
  readonly completionScope: PullRequestCompletionScope | null;
  readonly onRefresh: () => void;
  readonly onAddCommentToComposer?: ((comment: PullRequestComment) => void) | undefined;
}

function TimelineBody({
  body,
  markdown,
  cwd,
  environmentId,
  threadRef,
}: {
  body: string;
  markdown: boolean;
  cwd: string;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
}) {
  return (
    <div className="mt-3">
      {markdown ? (
        <PullRequestMarkdown
          text={body}
          cwd={cwd}
          environmentId={environmentId}
          threadRef={threadRef}
        />
      ) : (
        <p className="whitespace-pre-wrap text-xs text-muted-foreground">{body}</p>
      )}
    </div>
  );
}

function ActorName({ actor }: { actor: PullRequestActor | null }) {
  return <span className="font-semibold text-foreground">{actor?.login ?? "ghost"}</span>;
}

function TimelineMarker({
  children,
  className,
}: {
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <span
      className={cn(
        "absolute left-0 top-1/2 z-10 flex size-8 -translate-y-1/2 items-center justify-center bg-background",
        className,
      )}
    >
      {children}
    </span>
  );
}

function IconMarker({ icon, className }: { icon: ReactNode; className?: string | undefined }) {
  return (
    <TimelineMarker className={className}>
      <span className="flex size-7 items-center justify-center bg-background text-muted-foreground">
        {icon}
      </span>
    </TimelineMarker>
  );
}

function ActorTimelineMarker({
  actors,
  className,
  fallback,
  muted = false,
}: {
  actors: ReadonlyArray<PullRequestActor>;
  className?: string | undefined;
  fallback: ReactNode;
  muted?: boolean;
}) {
  const actor = actors[0];
  return actor === undefined ? (
    <IconMarker className={className} icon={fallback} />
  ) : (
    <TimelineMarker className={className}>
      <PullRequestActorAvatar
        actor={actor}
        className={cn(
          "size-7 bg-muted text-3xs transition-opacity",
          muted && "opacity-45 grayscale",
        )}
      />
    </TimelineMarker>
  );
}

function friendlyReviewState(value: string): string {
  const words = value.toLowerCase().replaceAll("_", " ").replaceAll("-", " ");
  return words.replace(/^\w/u, (letter) => letter.toUpperCase());
}

function ReviewStateBadge({ state }: { state: string }) {
  return (
    <span className="text-3xs font-medium text-muted-foreground">{friendlyReviewState(state)}</span>
  );
}

function AddToChatButton({
  comment,
  reactions,
}: {
  comment: PullRequestComment;
  reactions: ReactionSurface;
}) {
  const gt = useGT();
  const onAddToChat = reactions.onAddToChat;
  return onAddToChat === undefined ? null : (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          className="-mt-1 shrink-0"
          aria-label={gt`Add to chat`}
          onClick={() => onAddToChat(comment)}
        />
      }
      label={
        <>
          <T>Add to chat</T>
        </>
      }
    >
      <MessageSquarePlusIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

type OpenOnHost = (
  url: string,
  event: { readonly metaKey: boolean; readonly ctrlKey: boolean; readonly button?: number },
) => void;

function OpenOnHostButton({ url, onOpen }: { url: string | null; onOpen: OpenOnHost }) {
  const gt = useGT();
  return url === null ? null : (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      className="-mr-1 shrink-0"
      aria-label={gt`Open activity on host`}
      onClick={(event) => onOpen(url, event)}
    >
      <ExternalLinkIcon className="size-3" />
    </Button>
  );
}

function ConversationCard({
  event,
  editable,
  cwd,
  onOpen,
  reactions,
  showPath = true,
  reply = false,
  resolveButton = null,
}: {
  event: PullRequestTimelineEvent;
  editable: PullRequestComment | null;
  cwd: string;
  onOpen: OpenOnHost;
  reactions: ReactionSurface;
  showPath?: boolean;
  /** A reply goes with its conversation, from the card that heads it. */
  reply?: boolean;
  resolveButton?: ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const canReact = reactions.canReact(event);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const updateComment = useAtomCommand(pullRequestEnvironment.updateComment, {
    reportFailure: false,
  });

  const save = async (body: string) => {
    if (editable === null || saving || editable.kind === "review") return;
    setSaving(true);
    const result = await updateComment({
      environmentId: reactions.environmentId,
      input: { ...reactions.reference, commentId: editable.id, kind: editable.kind, body },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: m(msg`Could not save the comment`) });
      return;
    }
    setEditing(false);
    reactions.onRefresh();
  };

  return (
    <article
      {...(reactions.revealAnchor != null &&
      pullRequestAnchorMatchesUrl(reactions.revealAnchor, event.url)
        ? {
            "data-pr-link-target": true,
            tabIndex: -1,
            // Inset: the collapsible panel clips an outer ring's left and right edges.
            className: "group rounded-lg py-2 ring-1 ring-inset ring-primary/40 outline-none",
          }
        : { className: "group py-2" })}
    >
      <div className="px-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <h2 className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
              <PullRequestActorAvatar actor={event.actor} className="size-6 text-3xs" />
              {event.kind === "review" ? (
                <T>
                  <Var>
                    <ActorName actor={event.actor} />
                  </Var>{" "}
                  <span className="text-muted-foreground">reviewed</span>
                </T>
              ) : event.kind === "comment" ? (
                <T>
                  <Var>
                    <ActorName actor={event.actor} />
                  </Var>{" "}
                  <span className="text-muted-foreground">commented</span>
                </T>
              ) : (
                <>
                  <ActorName actor={event.actor} />
                  <span className="text-muted-foreground">{event.title}</span>
                </>
              )}
              {event.reviewState ? <ReviewStateBadge state={event.reviewState} /> : null}
            </h2>
            <PullRequestMetaLine className="mt-1 flex-wrap text-2xs text-muted-foreground">
              <span>
                <RelativeTime timestamp={event.at} />
              </span>
              {showPath && event.path ? (
                <span className="inline-flex min-w-0 items-center gap-1">
                  <FileCode2Icon aria-hidden className="size-3 shrink-0" />
                  <span className="truncate">{event.path}</span>
                </span>
              ) : null}
            </PullRequestMetaLine>
          </div>
          <PullRequestCommentActions
            body={event.body ?? ""}
            url={event.url}
            onOpen={onOpen}
            onAddToComposer={
              event.comment && reactions.onAddCommentToComposer
                ? () => {
                    if (event.comment) reactions.onAddCommentToComposer?.(event.comment);
                  }
                : undefined
            }
          />
          {editable !== null && !editing ? (
            <PullRequestEditButton aria-label={gt`Edit comment`} onClick={() => setEditing(true)} />
          ) : null}
          {resolveButton}
          {event.body && event.comment && !reply ? (
            <AddToChatButton comment={event.comment} reactions={reactions} />
          ) : null}
          {canReact || event.reactions.length > 0 ? (
            <PullRequestReactionBar
              className="ml-auto justify-end"
              reactions={event.reactions}
              canReact={canReact}
              subjectId={event.id}
              environmentId={reactions.environmentId}
              reference={reactions.reference}
              onRefresh={reactions.onRefresh}
            />
          ) : null}
        </div>
      </div>
      {editing && editable !== null ? (
        <div className="px-3 pb-3 pt-3">
          <PullRequestMarkdownEditor
            value={editable.body}
            cwd={cwd}
            environmentId={reactions.environmentId}
            completionScope={reactions.completionScope}
            threadRef={reactions.threadRef}
            label={gt`Edit comment`}
            saving={saving}
            onSave={(body) => void save(body)}
            onCancel={() => setEditing(false)}
          />
        </div>
      ) : event.body ? (
        <div className="px-3 pb-3">
          <TimelineBody
            body={event.body}
            markdown={event.markdown}
            cwd={cwd}
            environmentId={reactions.environmentId}
            threadRef={reactions.threadRef}
          />
        </div>
      ) : null}
    </article>
  );
}

function uniqueConversationActors(events: ReadonlyArray<PullRequestTimelineEvent>) {
  const actors = new Map<string, PullRequestActor>();
  for (const event of events) {
    const actor = event.actor;
    if (actor !== null && !actors.has(actor.login)) actors.set(actor.login, actor);
  }
  return [...actors.values()];
}

interface Disclosure {
  readonly saved: boolean | undefined;
  readonly onChange: (open: boolean) => void;
}

function ConversationGroup({
  disclosure,
  revealAnchor,
  events,
  editable,
  cwd,
  onOpen,
  reactions,
}: {
  disclosure: Disclosure;
  revealAnchor?: string | null;
  events: ReadonlyArray<PullRequestTimelineEvent>;
  editable: ReadonlyMap<string, PullRequestComment>;
  cwd: string;
  onOpen: OpenOnHost;
  reactions: ReactionSurface;
}) {
  const [open, setOpenState] = useState(
    () =>
      disclosure.saved ??
      (revealAnchor != null &&
        events.some((event) => pullRequestAnchorMatchesUrl(revealAnchor, event.url))),
  );
  const setOpen = (next: boolean) => {
    setOpenState(next);
    disclosure.onChange(next);
  };
  const gt = useGT();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const actors = uniqueConversationActors(events);
  const first = events[0];
  if (first === undefined) return null;

  return (
    <div className="relative mb-5 pl-12 [contain-intrinsic-block-size:48px] [content-visibility:auto]">
      <ActorTimelineMarker
        actors={actors}
        className="top-6"
        fallback={<MessageSquareIcon className="size-3.5" />}
        muted={!open}
      />
      <Collapsible open={open} onOpenChange={setOpen}>
        <div>
          <CollapsibleTrigger
            className={cn(
              "flex w-full min-w-0 items-center gap-3 py-2 text-left transition-opacity hover:opacity-100",
              open ? "text-foreground opacity-100" : "text-muted-foreground opacity-55",
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-semibold">
                {gt`${plural(
                  { count: events.length },
                  {
                    one: part`${{ formatted: formatCount(events.length) }} comment`,
                    other: part`${{ formatted: formatCount(events.length) }} comments`,
                  },
                )}`}
              </span>
              <span className="block truncate text-3xs text-muted-foreground">
                {gt`${plural(
                  { count: actors.length },
                  {
                    one: part`${{ formatted: formatCount(actors.length) }} author`,
                    other: part`${{ formatted: formatCount(actors.length) }} authors`,
                  },
                )}`}{" "}
                · <RelativeTime timestamp={first.at} />
              </span>
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                open && "rotate-180",
              )}
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            {open ? (
              <div className="mt-1 space-y-1">
                {events.map((event) => (
                  <ConversationCard
                    // Host comment ids can collide across pull requests.
                    key={`${reactions.reference.projectId}#${reactions.reference.number}:${event.id}`}
                    event={event}
                    editable={editable.get(event.id) ?? null}
                    cwd={cwd}
                    onOpen={onOpen}
                    reactions={reactions}
                  />
                ))}
              </div>
            ) : null}
          </CollapsiblePanel>
        </div>
      </Collapsible>
    </div>
  );
}

function ReviewThreadEvent({
  disclosure,
  revealAnchor,
  event,
  thread,
  editable,
  cwd,
  onOpen,
  reactions,
  detail,
}: {
  disclosure: Disclosure;
  revealAnchor?: string | null;
  event: PullRequestTimelineEvent;
  thread: PullRequestTimelineThread;
  detail: PullRequestDetailView;
  editable: ReadonlyMap<string, PullRequestComment>;
  cwd: string;
  onOpen: OpenOnHost;
  reactions: ReactionSurface;
}) {
  const gt = useGT();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const dismissed = pullRequestReviewOutcome(event.reviewState) === "dismissed";
  const [expanded, setExpanded] = useState(
    () =>
      disclosure.saved ??
      ((revealAnchor != null &&
        [event, ...thread.replies].some((item) =>
          pullRequestAnchorMatchesUrl(revealAnchor, item.url),
        )) ||
        (!thread.isResolved && !dismissed)),
  );
  const replyCount = thread.replies.length + thread.moreReplies;

  return (
    <div className="group relative mb-5 pl-12 [contain-intrinsic-block-size:48px] [content-visibility:auto]">
      <ActorTimelineMarker
        actors={event.actor ? [event.actor] : []}
        className="top-4"
        fallback={<MessageSquareIcon className="size-3.5" />}
        muted={!expanded}
      />
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2 px-2 py-2 text-left text-2xs text-muted-foreground hover:text-foreground"
        aria-expanded={expanded}
        onClick={() => {
          setExpanded(!expanded);
          disclosure.onChange(!expanded);
        }}
      >
        {thread.path === null ? (
          <span className="min-w-0 truncate">
            <T context="review thread without a file">Overview</T>
          </span>
        ) : (
          <>
            <FileCode2Icon aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 truncate font-mono">
              {thread.line === null ? thread.path : `${thread.path}:${thread.line}`}
            </span>
          </>
        )}
        {thread.isResolved ? (
          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-success-foreground">
            <CircleCheckIcon aria-hidden className="size-3" />
            <T context="review thread state">Resolved</T>
          </span>
        ) : null}
        {dismissed ? (
          <span className="shrink-0 font-medium">
            <T>Review dismissed</T>
          </span>
        ) : null}
        {thread.isOutdated ? (
          <span className="shrink-0 font-medium">
            <T context="review thread state">Outdated</T>
          </span>
        ) : null}
        {expanded ? null : (
          <span className="shrink-0">
            · {event.actor?.login ?? "ghost"}
            {replyCount > 0 ? (
              <>
                {" "}
                ·{" "}
                {gt`${plural(
                  { count: replyCount },
                  {
                    one: part`${{ formatted: formatCount(replyCount) }} reply`,
                    other: part`${{ formatted: formatCount(replyCount) }} replies`,
                  },
                )}`}
              </>
            ) : null}
          </span>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn("ml-auto size-3.5 shrink-0 transition-transform", expanded && "rotate-180")}
        />
      </button>
      {expanded ? (
        <>
          <ConversationCard
            event={event}
            editable={editable.get(event.id) ?? null}
            cwd={cwd}
            onOpen={onOpen}
            reactions={reactions}
            showPath={false}
            resolveButton={
              <PullRequestResolveThreadButton
                environmentId={reactions.environmentId}
                reference={reactions.reference}
                detail={detail}
                thread={thread}
                onRefresh={reactions.onRefresh}
              />
            }
          />
          {thread.replies.length > 0 ? (
            <div className="ml-2 space-y-1 border-l border-border/60 pl-3">
              {thread.replies.map((reply) => (
                <ConversationCard
                  key={reply.id}
                  event={reply}
                  editable={editable.get(reply.id) ?? null}
                  cwd={cwd}
                  onOpen={onOpen}
                  reactions={reactions}
                  showPath={false}
                  reply
                />
              ))}
            </div>
          ) : null}
        </>
      ) : null}
      {thread.hasMoreReplies ? (
        <div className="px-2">
          <PullRequestMoreReplies {...thread} threadRef={reactions.threadRef} />
        </div>
      ) : null}
    </div>
  );
}

function CommitEvent({
  event,
  onOpen,
}: {
  event: PullRequestTimelineEvent;
  onOpen: (oid: string) => void;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      className="group relative mb-5 block w-full cursor-pointer rounded-sm pl-12 text-left outline-none [contain-intrinsic-block-size:48px] [content-visibility:auto] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      aria-label={gt`View commit ${{ sha: event.id }}`}
      onClick={() => onOpen(event.id)}
    >
      <ActorTimelineMarker
        actors={event.commitAuthors}
        fallback={<GitCommitHorizontalIcon className="size-3.5" />}
      />
      <div className="flex min-w-0 items-center gap-2.5 py-1.5">
        <div className="min-w-0 flex-1">
          <div
            className="truncate text-xs font-semibold text-foreground transition-colors group-hover:text-primary"
            dir={event.body ? textDirection(event.body) : undefined}
          >
            {event.body ?? gt`Untitled commit`}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-3xs text-muted-foreground">
            <code className="font-mono">{event.id.slice(0, 7)}</code>
            <span>
              <RelativeTime timestamp={event.at} />
            </span>
          </div>
        </div>
        {event.additions !== null && event.deletions !== null ? (
          <PullRequestDiffStat
            additions={event.additions}
            deletions={event.deletions}
            className="ml-auto shrink-0 font-mono text-3xs"
          />
        ) : null}
      </div>
    </button>
  );
}

function LifecycleEvent({
  event,
  term,
}: {
  event: PullRequestTimelineEvent;
  term: ChangeRequestTermKind;
}) {
  const gt = useGT();
  const presentation =
    event.kind === "opened"
      ? {
          icon: <PullRequestGlyph.pullRequest className="size-3.5" />,
          label: gt`${select(
            { term },
            {
              mr: "Merge request",
              cr: "Change request",
              other: "Pull request",
            },
          )} opened`,
        }
      : event.kind === "merged"
        ? {
            icon: <PullRequestGlyph.merged className="size-3.5" />,
            label: gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} merged`,
          }
        : {
            icon: <PullRequestGlyph.closed className="size-3.5" />,
            label: gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} closed`,
          };

  return (
    <div className="relative mb-5 pl-12 [contain-intrinsic-block-size:48px] [content-visibility:auto]">
      <IconMarker icon={presentation.icon} />
      <div className="py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {event.actor ? <ActorName actor={event.actor} /> : null}
          <span className="font-semibold text-foreground">{presentation.label}</span>
        </div>
        <div className="mt-0.5 text-2xs text-muted-foreground">
          <RelativeTime timestamp={event.at} />
        </div>
      </div>
    </div>
  );
}

function staleReviewOutcomeLabel(
  outcome: PullRequestReviewOutcome,
  gt: ReturnType<typeof useGT>,
): string {
  switch (outcome) {
    case "approved":
      return gt`Approved, before the latest commits`;
    case "changes-requested":
      return gt`Changes requested, before the latest commits`;
    case "dismissed":
      return gt`Review dismissed, before the latest commits`;
  }
}

function ReviewVerdictEvent({
  event,
  outcome,
  stale,
  cwd,
  onOpen,
  reactions,
}: {
  event: PullRequestTimelineEvent;
  outcome: PullRequestReviewOutcome;
  stale: boolean;
  cwd: string;
  onOpen: OpenOnHost;
  reactions: ReactionSurface;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const canReact = reactions.canReact(event);
  const isTarget =
    reactions.revealAnchor != null &&
    pullRequestAnchorMatchesUrl(reactions.revealAnchor, event.url);
  return (
    <div
      data-pr-link-target={isTarget ? "true" : undefined}
      tabIndex={isTarget ? -1 : undefined}
      className={cn(
        "group relative mb-5",
        isTarget
          ? "ml-12 rounded-lg px-2 ring-1 ring-inset ring-primary/40 outline-none"
          : "pl-12 [contain-intrinsic-block-size:48px] [content-visibility:auto]",
        isTarget && event.body && "pb-2",
      )}
    >
      <ActorTimelineMarker
        actors={event.actor ? [event.actor] : []}
        className={cn("top-6", isTarget && "-left-12")}
        fallback={<PullRequestReviewOutcomeIcon outcome={outcome} />}
      />
      <div className="flex min-w-0 flex-wrap items-center gap-2 py-1.5">
        <div className="min-w-0 flex-1">
          <h2 className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
            <ActorName actor={event.actor} />
            <SharedTooltipTrigger
              disabled={!stale}
              render={
                <span
                  className={cn(
                    "font-medium lowercase",
                    stale
                      ? "text-muted-foreground opacity-70"
                      : pullRequestReviewOutcomeToneClassName(outcome),
                  )}
                />
              }
              label={pullRequestReviewOutcomeStaleLabel(outcome, resolve)}
            >
              {stale ? (
                <>
                  <span aria-hidden>{pullRequestReviewOutcomeLabel(outcome, resolve)}</span>
                  <span className="sr-only">{staleReviewOutcomeLabel(outcome, gt)}</span>
                </>
              ) : (
                pullRequestReviewOutcomeLabel(outcome, resolve)
              )}
            </SharedTooltipTrigger>
          </h2>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <PullRequestMetaLine className="flex-wrap text-2xs text-muted-foreground">
              <span>
                <RelativeTime timestamp={event.at} />
              </span>
              {event.path ? (
                <span className="inline-flex min-w-0 items-center gap-1">
                  <FileCode2Icon aria-hidden className="size-3 shrink-0" />
                  <span className="truncate">{event.path}</span>
                </span>
              ) : null}
            </PullRequestMetaLine>
          </div>
        </div>
        {event.body && event.comment ? (
          <AddToChatButton comment={event.comment} reactions={reactions} />
        ) : null}
        {canReact || event.reactions.length > 0 ? (
          <PullRequestReactionBar
            className="ml-auto justify-end"
            reactions={event.reactions}
            canReact={canReact}
            subjectId={event.id}
            environmentId={reactions.environmentId}
            reference={reactions.reference}
            onRefresh={reactions.onRefresh}
          />
        ) : null}
        <PullRequestCommentActions body={event.body ?? ""} url={event.url} onOpen={onOpen} />
      </div>
      {event.body ? (
        <TimelineBody
          body={event.body}
          markdown={event.markdown}
          cwd={cwd}
          environmentId={reactions.environmentId}
          threadRef={reactions.threadRef}
        />
      ) : null}
    </div>
  );
}

// Session-only: switching threads unmounts the panel, and the Timeline comes back where it was left.
const timelineScrollTopByScopeKey = new Map<string, number>();
// Opened and closed conversations, by row key: their height decides where a scroll position lands.
const timelineDisclosureByScopeKey = new Map<string, Map<string, boolean>>();

export function PullRequestTimelineTab({
  revealUrl,
  onRevealSettled,
  scrollerRef,
  detail,
  environmentId,
  threadRef = null,
  reference,
  order,
  onOpenCommit,
  onAddToChat,
  onRefresh,
  embedded = false,
  onAddCommentToComposer,
  onAddThreadCommentToComposer,
  onAddPendingToComposer,
}: {
  /** A clicked link to scroll to and mark, until onRevealSettled reports it shown. */
  revealUrl?: string | undefined;
  onRevealSettled?: ((revealUrl: string) => void) | undefined;
  scrollerRef: (node: HTMLElement | null) => void;
  detail: PullRequestDetailView;
  environmentId: EnvironmentId;
  threadRef?: ScopedThreadRef | null;
  reference: PullRequestRef;
  order: "newest" | "oldest";
  onOpenCommit: (oid: string) => void;
  onAddToChat?: (subject: PullRequestChatSubject) => void;
  onRefresh: () => void;
  embedded?: boolean;
  onAddCommentToComposer?: (comment: PullRequestComment) => void;
  onAddPendingToComposer?: ((comment: PendingReviewComment) => void) | undefined;
  onAddThreadCommentToComposer?: (
    thread: PullRequestReviewThread,
    comment: PullRequestThreadComment,
  ) => void;
}) {
  const resolve = useMessages();
  const reviewKey = usePullRequestReviewKey(environmentId, reference);
  const pending = usePendingReviewComments(reviewKey, detail.reviewThreads);
  const { threads: conversations, pendingComments } = groupPendingReviewComments(
    detail.reviewThreads,
    pending,
  );
  // Private host drafts use the merged list, including its successful-removal tombstones.
  // Keeping them in the ordinary discussion would duplicate cards or resurrect a discarded draft.
  const hostedPendingIds = new Set(
    detail.reviewThreads.flatMap((thread) =>
      thread.comments.flatMap((comment) => (comment.pendingReviewId ? [comment.id] : [])),
    ),
  );
  const events = buildPullRequestTimeline(
    {
      ...detail,
      comments: detail.comments.filter((comment) => !hostedPendingIds.has(comment.id)),
      reviewThreads: conversations,
    },
    resolve,
  );
  const location = parsePullRequestAnchor(revealUrl);
  const revealAnchor = location?.kind === "timeline" ? location.anchor : null;
  // The linked item stays marked and open after it is shown, until another link replaces it.
  const [linked, setLinked] = useState<{ readonly anchor: string; readonly count: number } | null>(
    () => (revealAnchor === null ? null : { anchor: revealAnchor, count: 1 }),
  );
  const [seenRevealUrl, setSeenRevealUrl] = useState(revealUrl);
  if (revealUrl !== seenRevealUrl) {
    setSeenRevealUrl(revealUrl);
    // Each click remounts the linked row, so it opens again even after the user closed it.
    if (revealAnchor !== null) setLinked({ anchor: revealAnchor, count: (linked?.count ?? 0) + 1 });
  }
  const anchor = linked
    ? resolvePullRequestReviewAnchor(linked.anchor, detail.comments, detail.reviewThreads)
    : null;
  const listRef = useRef<LegendListRef | null>(null);
  const matches = (event: PullRequestTimelineEvent) =>
    anchor !== null && pullRequestTimelineEventMatches(event, anchor);

  const threadActions = useReviewThreadActions(environmentId, reference, detail, onRefresh);
  const term = changeRequestTermKind(sourceControlClients.get(detail.provider).changeRequest);
  const newestCommitAt = newestPullRequestCommitAt(detail.commits);
  const reactions: ReactionSurface = {
    revealAnchor: anchor,
    canReact: (event) =>
      event.comment !== undefined && canReactPullRequestComment(detail, event.comment),
    onAddToChat: onAddToChat && ((comment) => onAddToChat({ kind: "comment", comment })),
    environmentId,
    threadRef,
    reference,
    completionScope: pullRequestCompletionScope(detail, environmentId, reference),
    onRefresh,
    onAddCommentToComposer,
  };
  const editable = new Map(
    events
      .flatMap((event) => (event.comment ? [event.comment] : []))
      .filter((comment) => canEditPullRequestComment(detail, comment))
      .map((comment) => [comment.id, comment] as const),
  );
  // Each order has its own position: the same offset would land on other events.
  const viewKey = `${environmentId}:${detail.url}:${order}`;
  const orderedEvents = order === "newest" ? events : events.toReversed();
  const rows = groupPullRequestTimelineConversations(orderedEvents);
  const targetIndex = rows.findIndex((row) =>
    row.kind === "comments" ? row.events.some(matches) : matches(row.event),
  );
  const stopHolding = useRef<(() => void) | null>(null);
  const reveal = useEffectEvent(() => {
    const list = listRef.current;
    const url = revealUrl;
    if (url === undefined || revealAnchor === null || targetIndex < 0 || !list) return;
    stopHolding.current?.();
    void list.scrollToIndex({ index: targetIndex, viewPosition: 0, animated: false }).then(() => {
      const scroller = list.getScrollableNode();
      const node = scroller?.querySelector<HTMLElement>("[data-pr-link-target=true]");
      if (scroller && node) stopHolding.current = holdLinkedNodeInView(node, scroller, () => 16);
      onRevealSettled?.(url);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveals a link destination after activity loading and virtual list mounting
  useEffect(() => {
    reveal();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs for each clicked link and again when activity resolves its row
  }, [revealUrl, targetIndex, rows]);
  const restoringScroll = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts a remounted Timeline back at the scroll position it left, before paint
  useLayoutEffect(() => {
    const scroller = listRef.current?.getScrollableNode();
    const scrollTop = timelineScrollTopByScopeKey.get(viewKey) ?? 0;
    if (!scroller || scrollTop === 0 || revealUrl !== undefined) return;
    restoringScroll.current = true;
    stopHolding.current = holdScrollTop(scroller, scrollTop, () => {
      restoringScroll.current = false;
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- restores once per mount
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the hold observes DOM outside React and must end with the tab
  useEffect(() => () => stopHolding.current?.(), [stopHolding]);
  const openLink = useOpenLink(threadRef);
  const openOnHost: OpenOnHost = (url, event) => {
    void openLink(url, { event }).catch(console.error);
  };

  const pendingCards = pendingComments.length ? (
    <div className="relative mb-5 pl-12">
      <IconMarker className="top-6" icon={<MessageSquareIcon className="size-3.5" />} />
      <div className="mb-1 px-3 text-xs font-medium text-muted-foreground">
        <T>
          Pending review · <Var>{pendingComments.length}</Var>
        </T>
      </div>
      {pendingComments.map((comment) => (
        <div key={comment.id}>
          <div className="flex min-w-0 items-center gap-1.5 px-3 text-2xs text-muted-foreground">
            <FileCode2Icon aria-hidden className="size-3 shrink-0" />
            <span className="truncate">{comment.path}</span>
          </div>
          <PendingReviewCommentCard
            comment={comment}
            environmentId={environmentId}
            reference={reference}
            canCopyLink={
              detail.capabilities.review.draftComment === true && detail.viewerPermissions.comment
            }
            onAddToComposer={
              onAddPendingToComposer ? () => onAddPendingToComposer(comment) : undefined
            }
          />
        </div>
      ))}
    </div>
  ) : null;

  const rowKey = (row: PullRequestTimelineRow) => {
    if (row.kind === "comments") {
      // A new comment joins a group at its newest end; the oldest keeps an open group mounted.
      const oldest = order === "newest" ? row.events.at(-1) : row.events[0];
      return `comments:${oldest?.id ?? "empty"}:${row.events.some(matches) ? (linked?.count ?? "") : ""}`;
    }
    const event = row.event;
    // A thread's resolution or dismissal remounts it, so its disclosure starts in the new state.
    return event.thread === undefined
      ? `${event.id}:${matches(event) ? (linked?.count ?? "") : ""}`
      : `thread:${event.id}:${matches(event) ? (linked?.count ?? "") : ""}:${event.thread.isResolved}:${pullRequestReviewOutcome(event.reviewState) === "dismissed"}`;
  };
  const disclosureKey = `${environmentId}:${detail.url}`;
  const disclosureFor = (row: PullRequestTimelineRow): Disclosure => {
    const key = rowKey(row);
    return {
      saved: timelineDisclosureByScopeKey.get(disclosureKey)?.get(key),
      onChange: (open) => {
        const saved = timelineDisclosureByScopeKey.get(disclosureKey) ?? new Map<string, boolean>();
        timelineDisclosureByScopeKey.set(disclosureKey, saved.set(key, open));
      },
    };
  };
  const renderRow = ({ item: row }: { item: PullRequestTimelineRow }) => {
    if (row.kind === "comments") {
      return (
        <ConversationGroup
          disclosure={disclosureFor(row)}
          events={row.events}
          revealAnchor={anchor}
          editable={editable}
          cwd={detail.workspaceRoot}
          onOpen={openOnHost}
          reactions={reactions}
        />
      );
    }
    const event = row.event;
    if (event.reviewThread) {
      const thread = event.reviewThread;
      return (
        <div
          className="relative mb-5 pl-12"
          {...(matches(event) ? { "data-pr-link-target": true, tabIndex: -1 } : {})}
        >
          <ReviewThreadCard
            {...threadActions(thread)}
            completionScope={reactions.completionScope}
            revealRequest={matches(event) ? linked?.count : undefined}
            thread={thread}
            workspaceRoot={detail.workspaceRoot}
            environmentId={environmentId}
            reference={reference}
            canReact={reactions.canReact(event)}
            onReacted={onRefresh}
            onAddToComposer={
              onAddThreadCommentToComposer
                ? (comment) => onAddThreadCommentToComposer(thread, comment)
                : undefined
            }
          />
        </div>
      );
    }
    if (event.thread) {
      return (
        <ReviewThreadEvent
          disclosure={disclosureFor(row)}
          event={event}
          thread={event.thread}
          detail={detail}
          revealAnchor={anchor}
          editable={editable}
          cwd={detail.workspaceRoot}
          onOpen={openOnHost}
          reactions={reactions}
        />
      );
    }
    if (event.kind === "commit") return <CommitEvent event={event} onOpen={onOpenCommit} />;
    const outcome = pullRequestReviewOutcome(event.reviewState);
    if (outcome !== null) {
      return (
        <ReviewVerdictEvent
          event={event}
          outcome={outcome}
          stale={isPullRequestVerdictStale(event.at, newestCommitAt)}
          cwd={detail.workspaceRoot}
          onOpen={openOnHost}
          reactions={reactions}
        />
      );
    }
    return <LifecycleEvent event={event} term={term} />;
  };

  if (events.length === 0 && pendingComments.length === 0) {
    return (
      <div
        ref={scrollerRef}
        tabIndex={-1}
        data-workspace-focus-default
        className="scrollbar-gutter-both h-full overflow-y-auto px-4 py-5 outline-none"
      >
        <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground">
          <PullRequestGlyph.pullRequest className="mb-2 size-5" />
          <p className="text-xs">
            <T>No activity yet.</T>
          </p>
        </div>
      </div>
    );
  }

  // Virtualized: a large pull request has thousands of events, and mounting every one stalls
  // the page. The connector line is drawn by the content container, behind the rows.
  return (
    <LegendList<PullRequestTimelineRow>
      ref={(list: LegendListRef | null) => {
        listRef.current = list;
        scrollerRef(list?.getScrollableNode() ?? null);
      }}
      data={rows}
      extraData={{ editable, reactions, newestCommitAt }}
      keyExtractor={rowKey}
      renderItem={renderRow}
      estimatedItemSize={140}
      onScroll={(event) => {
        if (!restoringScroll.current) {
          timelineScrollTopByScopeKey.set(viewKey, event.nativeEvent.contentOffset.y);
        }
      }}
      tabIndex={-1}
      data-workspace-focus-default
      className={cn(
        "scrollbar-gutter-both px-4 outline-none",
        embedded ? "h-[min(60vh,40rem)] py-2" : "h-full",
      )}
      contentContainerClassName="relative mx-auto w-full max-w-3xl before:absolute before:bottom-10 before:left-[15px] before:top-6 before:w-px before:bg-border/45"
      ListHeaderComponent={
        <div className="pt-5">
          {anchor !== null && targetIndex < 0 && revealUrl === undefined ? (
            <p role="status" className="py-4 text-xs text-muted-foreground">
              <T>The linked item is not in the loaded activity.</T>
            </p>
          ) : null}
          {order === "newest" ? pendingCards : null}
        </div>
      }
      ListFooterComponent={<div className="pb-5">{order === "oldest" ? pendingCards : null}</div>}
    />
  );
}
