import {
  SLACK_DEFAULT_COMMAND,
  slackConversationKey,
  slackWebUrl,
  type EnvironmentId,
  type SlackConversationRef,
  type SlackConversationSummary,
  type SlackMessage,
  type SlackPerson,
  type SlackRow,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale } from "gt-react";
import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  HashIcon,
  LockIcon,
  MailIcon,
  MessagesSquareIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";

import { PersonAvatar, PersonAvatarStack } from "../people/PersonAvatar";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SlackComposer, useSlackOutbox } from "./SlackComposer";
import { SlackConversationActions } from "./SlackConversationActions";
import { SlackNotConnectedState, SlackReconnectingBanner } from "./SlackConnectionStates";
import { SlackDeliveryLine, SlackMessageRun, SlackMessageRunScopeContext } from "./SlackMessageRun";
import { slackDayStartMs, slackReaderItems } from "./slackMessageRuns.logic";
import { safeLinkUrl } from "./slackMrkdwn";
import { slackOutboxView } from "./slackOutbox.logic";
import { slackMentionNames } from "./slackPresentation.logic";
import { useSlackConversation, type SlackConversationFailure } from "./useSlackConversation";

interface SlackConversationReaderProps {
  readonly environmentId: EnvironmentId;
  readonly conversation: SlackConversationRef;
  readonly placement: "panel" | "page";
  /** The row it was opened from: title and permalink while loading. */
  readonly row?: SlackRow | undefined;
  /** Panel only: the back arrow and Esc. */
  readonly onBack?: (() => void) | undefined;
}

type Gt = ReturnType<typeof useGT>;

function conversationTitle(
  gt: Gt,
  summary: SlackConversationSummary | undefined,
  row: SlackRow | undefined,
): string {
  if (summary === undefined) return "";
  switch (summary.kind) {
    case "channel":
    case "private-channel":
      return `#${summary.name ?? summary.id}`;
    case "dm":
      return summary.name ?? row?.author?.name ?? gt("Direct message");
    case "group-dm":
      return summary.name ?? gt("Group message");
  }
}

function conversationKindLabel(gt: Gt, summary: SlackConversationSummary | undefined): string {
  switch (summary?.kind) {
    case "dm":
      return gt("Direct message");
    case "group-dm":
      return gt("Group message");
    default:
      return "";
  }
}

function otherPeople(
  candidates: ReadonlyArray<SlackPerson | null | undefined>,
  viewerId: string | undefined,
): ReadonlyArray<SlackPerson> {
  const people = new Map<string, SlackPerson>();
  for (const person of candidates) {
    if (person == null || person.isBot || (viewerId !== undefined && person.id === viewerId)) {
      continue;
    }
    const key = person.id ?? person.name;
    if (key && !people.has(key)) people.set(key, person);
  }
  return [...people.values()];
}

function HeaderPhoto({
  isThread,
  summary,
  title,
  people,
}: {
  readonly isThread: boolean;
  readonly summary: SlackConversationSummary | undefined;
  readonly title: string;
  readonly people: ReadonlyArray<SlackPerson>;
}) {
  const icon = (children: ReactNode) => (
    <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground">
      {children}
    </span>
  );
  if (isThread) return icon(<MessagesSquareIcon aria-hidden className="size-4" />);
  switch (summary?.kind) {
    case undefined:
      return null;
    case "channel":
      return icon(<HashIcon aria-hidden className="size-4" />);
    case "private-channel":
      return icon(<LockIcon aria-hidden className="size-4" />);
    case "dm": {
      const person = people[0];
      return <PersonAvatar name={title} imageUrl={person?.avatarUrl} size="md" />;
    }
    case "group-dm":
      return people.length === 0 ? (
        <PersonAvatar name={title} size="md" />
      ) : (
        <PersonAvatarStack
          people={people.map((person, index) => ({
            key: person.id ?? `${index}:${person.name ?? ""}`,
            name: person.name,
            imageUrl: person.avatarUrl,
          }))}
          max={3}
          size="sm"
        />
      );
  }
}

function IconAction({
  label,
  onClick,
  href,
  children,
}: {
  readonly label: string;
  readonly onClick?: () => void;
  readonly href?: string;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={label}
            {...(href === undefined
              ? { onClick }
              : { render: <a href={href} target="_blank" rel="noopener noreferrer" /> })}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function DayDivider({ dayStartMs, timeZone }: { dayStartMs: number; timeZone: string }) {
  const gt = useGT();
  const locale = useLocale();
  // Read once per mount: the reader is remounted per conversation, so "Today" only goes stale
  // while one conversation stays open across midnight.
  const [now] = useState(Date.now);
  const today = slackDayStartMs(now, timeZone);
  const year = (ms: number) =>
    new Intl.DateTimeFormat(locale, { timeZone, year: "numeric" }).format(ms);
  const label =
    dayStartMs === today
      ? gt("Today")
      : dayStartMs === slackDayStartMs(today - 1, timeZone)
        ? gt("Yesterday")
        : new Intl.DateTimeFormat(locale, {
            timeZone,
            weekday: "long",
            month: "long",
            day: "numeric",
            ...(year(dayStartMs) === year(now) ? {} : { year: "numeric" }),
          }).format(dayStartMs);
  return (
    <div role="separator" aria-label={label} className="flex items-center gap-3 pt-5 pb-1">
      <span aria-hidden className="h-px flex-1 bg-border" />
      <span aria-hidden className="text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}

function NewDivider() {
  const gt = useGT();
  return (
    <div role="separator" aria-label={gt("New messages")} className="flex items-center gap-3 pt-3">
      <span aria-hidden className="h-px flex-1 bg-info/45" />
      <span aria-hidden className="text-xs font-medium text-info-foreground">
        {gt("New")}
      </span>
    </div>
  );
}

function PageRetry({
  text,
  disabled,
  onRetry,
}: {
  readonly text: string;
  readonly disabled?: boolean;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center justify-center gap-2 py-2 text-xs text-muted-foreground">
      <span>{text}</span>
      <Button size="xs" variant="outline" disabled={disabled} onClick={onRetry}>
        {gt("Try again")}
      </Button>
    </div>
  );
}

function MessageSkeletonRow({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex gap-3 py-2">
      <Skeleton shape="pill" className="mt-0.5 size-8 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 pt-1">
        <Skeleton className="h-3 w-28" />
        {children}
      </div>
    </div>
  );
}

function MessageSkeleton() {
  return (
    <div aria-hidden className="flex flex-col">
      <MessageSkeletonRow>
        <Skeleton className="h-3 w-11/12" />
      </MessageSkeletonRow>
      <MessageSkeletonRow>
        <Skeleton className="h-3 w-3/5" />
      </MessageSkeletonRow>
      <MessageSkeletonRow>
        <Skeleton className="h-3 w-3/4" />
      </MessageSkeletonRow>
    </div>
  );
}

function ReaderMessage({
  title,
  description,
  action,
}: {
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
}) {
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        {description === undefined ? null : <EmptyDescription>{description}</EmptyDescription>}
      </EmptyHeader>
      {action === undefined ? null : <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

/** Keyed by environment and conversation so no state or in-flight read outlives either. */
export function SlackConversationReader(props: SlackConversationReaderProps) {
  return (
    <SlackConversationReaderBody
      key={`${props.environmentId}|${slackConversationKey(props.conversation)}`}
      {...props}
    />
  );
}

function SlackConversationReaderBody({
  environmentId,
  conversation: conversationRef,
  placement,
  row,
  onBack,
}: SlackConversationReaderProps) {
  const gt = useGT();
  const navigate = useNavigate({ from: "/slack" });
  const reader = useSlackConversation(environmentId, conversationRef);
  const [panelThread, setPanelThread] = useState<SlackConversationRef | null>(null);
  const { conversation, messages, failure } = reader;
  const status = reader.activity.state?.status;
  const summary = conversation?.conversation ?? row?.conversation;
  const isThread = conversationRef.threadTs !== undefined;
  const topic = conversation?.conversation.topic;
  const teamId =
    (status !== undefined && status._tag !== "not-connected" ? status.teamId : undefined) ??
    summary?.teamId;
  const reportedPermalink =
    conversation?.permalink ??
    row?.permalink ??
    (teamId === undefined
      ? null
      : slackWebUrl({
          teamId,
          channelId: conversationRef.channelId,
          ...(conversationRef.threadTs === undefined ? {} : { threadTs: conversationRef.threadTs }),
        }));
  const permalink = reportedPermalink === null ? null : safeLinkUrl(reportedPermalink);
  const readable = failure?.reason !== "not-found" && (row?.readable ?? true);
  const title = conversationTitle(gt, summary, row);
  const kind = isThread ? gt("Thread") : conversationKindLabel(gt, summary);
  const reconnecting =
    placement === "panel" && status?._tag === "reconnecting" && status.userId !== undefined;
  const viewerId =
    status !== undefined && status._tag !== "not-connected" ? status.userId : undefined;
  const mentionNames = slackMentionNames(
    messages,
    viewerId === undefined ? undefined : { id: viewerId, label: gt("you") },
  );
  const people = otherPeople([row?.author, ...messages.map((message) => message.author)], viewerId);
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const outbox = useSlackOutbox({
    environmentId,
    conversation: conversationRef,
    messages,
    viewerId,
  });
  const viewer: SlackPerson = messages.find(
    (message) => viewerId !== undefined && message.author?.id === viewerId,
  )?.author ?? {
    ...(viewerId === undefined ? {} : { id: viewerId }),
    name: gt("You"),
    isBot: false,
  };
  const shown = slackOutboxView(outbox.items, messages, viewer);
  const showComposer =
    outbox.canSend &&
    viewerId !== undefined &&
    status?._tag !== "not-connected" &&
    failure === null &&
    readable;

  const openThread = (message: SlackMessage) => {
    const threadTs = message.threadTs ?? message.ts;
    if (placement === "panel") {
      setPanelThread({ channelId: conversationRef.channelId, threadTs });
      return;
    }
    void navigate({
      search: (previous) => ({ ...previous, channel: conversationRef.channelId, thread: threadTs }),
    });
  };

  const markUnseen = () => {
    void reader.markUnseen();
    if (placement === "panel") onBack?.();
  };
  // An unreadable conversation offers only Open in Slack, which needs no real summary.
  const actionSummary: SlackConversationSummary | undefined =
    summary ??
    (readable ? undefined : { id: conversationRef.channelId, kind: "channel", name: null });
  const actions = (actionPlacement: "header" | "footer") =>
    actionSummary === undefined ? null : (
      <SlackConversationActions
        environmentId={environmentId}
        conversation={conversationRef}
        summary={actionSummary}
        permalink={permalink}
        readable={readable}
        placement={actionPlacement}
        onMarkUnread={reader.canMarkUnseen ? markUnseen : undefined}
      />
    );
  const retryButton = (
    <Button
      size="sm"
      variant="outline"
      disabled={reader.isPending && !reader.slow}
      onClick={reader.retry}
    >
      {gt("Try again")}
    </Button>
  );

  if (panelThread !== null) {
    return (
      <SlackConversationReader
        environmentId={environmentId}
        conversation={panelThread}
        placement="panel"
        onBack={() => setPanelThread(null)}
      />
    );
  }

  const failureBody = (current: SlackConversationFailure): ReactNode => {
    switch (current.reason) {
      case "not-found":
        return <ReaderMessage title={gt("Can't show this here")} />;
      case "rate-limited":
        return (
          <ReaderMessage
            title={
              current.retryAfterSeconds === undefined
                ? gt("Slack is busy. Try again in a moment.")
                : gt(
                    "Slack is busy. Try again in {count, plural, one {# second} other {# seconds}}.",
                    { count: current.retryAfterSeconds },
                  )
            }
            action={retryButton}
          />
        );
      case "missing-tool":
      case "unauthenticated":
        return (
          <SlackNotConnectedState
            environmentId={environmentId}
            status={{
              _tag: "not-connected",
              reason: current.reason,
              command: status?._tag === "not-connected" ? status.command : SLACK_DEFAULT_COMMAND,
            }}
          />
        );
      case "unavailable":
        return (
          <ReaderMessage
            title={gt("Couldn't load this conversation")}
            description={gt("Slack can't be reached right now.")}
            action={retryButton}
          />
        );
      case "missing-scope":
        return (
          <ReaderMessage
            title={gt("Couldn't load this conversation")}
            description={gt("Slack hasn't given RuCode access to read this conversation.")}
            action={retryButton}
          />
        );
      case "failed":
        return <ReaderMessage title={gt("Couldn't load this conversation")} action={retryButton} />;
    }
  };

  const messageBody = (): ReactNode => {
    if (conversation === null) {
      return reader.slow ? (
        <ReaderMessage title={gt("Slack is busy. Try again in a moment.")} action={retryButton} />
      ) : (
        <MessageSkeleton />
      );
    }
    if (shown.messages.length === 0) {
      return <ReaderMessage title={gt("No messages yet")} />;
    }
    const more = reader.earlierFailed ? (
      <PageRetry
        text={isThread ? gt("Couldn't load more replies") : gt("Couldn't load earlier messages")}
        disabled={reader.loadingMore}
        onRetry={() => void reader.loadMore()}
      />
    ) : reader.nextCursor === undefined ? null : (
      <Button
        size="xs"
        variant="ghost-muted"
        className="self-center"
        disabled={reader.loadingMore}
        onClick={() => void reader.loadMore()}
      >
        {isThread ? gt("Show more replies") : gt("Show earlier messages")}
      </Button>
    );
    const items = slackReaderItems({
      messages: shown.messages,
      firstUnreadTs: reader.firstUnreadTs,
      timeZone,
    });
    return (
      <SlackMessageRunScopeContext
        value={{ environmentId, conversation: conversationRef, summary, mentionNames }}
      >
        <div className="flex flex-col">
          {isThread ? null : more}
          {items.map((item) =>
            item.kind === "day" ? (
              <DayDivider key={item.key} dayStartMs={item.dayStartMs} timeZone={timeZone} />
            ) : item.kind === "new" ? (
              <NewDivider key={item.key} />
            ) : (
              <SlackMessageRun
                key={item.key}
                run={item}
                viewerId={viewerId}
                placement={placement}
                {...(isThread ? {} : { onReplyInThread: openThread })}
                renderDelivery={(message) => {
                  const delivery = shown.delivery.get(message.ts);
                  return delivery === undefined ? null : <SlackDeliveryLine state={delivery} />;
                }}
                unposted={(message) => {
                  const delivery = shown.delivery.get(message.ts);
                  return delivery === "sending"
                    ? "sending"
                    : delivery === "failed" || delivery === "unconfirmed"
                      ? "not-sent"
                      : undefined;
                }}
              />
            ),
          )}
          {isThread ? more : null}
          {reader.newerFailed ? (
            <PageRetry text={gt("Couldn't load newer messages")} onRetry={reader.retryNewer} />
          ) : null}
        </div>
      </SlackMessageRunScopeContext>
    );
  };

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || onBack === undefined || event.defaultPrevented) return;
        event.preventDefault();
        onBack();
      }}
    >
      <div
        className={cn(
          "flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 py-1",
          placement === "page" ? "px-4" : "px-2",
        )}
      >
        {placement === "panel" && onBack !== undefined ? (
          <IconAction label={gt("Back")} onClick={onBack}>
            <ArrowLeftIcon aria-hidden className="size-3.5" />
          </IconAction>
        ) : null}
        <HeaderPhoto isThread={isThread} summary={summary} title={title} people={people} />
        <div className="flex min-w-24 flex-1 basis-0 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="min-w-0 truncate text-sm font-medium text-foreground">{title}</h2>
            {kind === "" || kind === title ? null : (
              <span className="min-w-0 shrink truncate text-sm text-muted-foreground">{kind}</span>
            )}
          </div>
          {placement === "page" && !isThread && !reader.isPending && topic ? (
            <Tooltip>
              <TooltipTrigger
                render={<p className="shrink-0 truncate text-xs text-muted-foreground" />}
              >
                {topic}
              </TooltipTrigger>
              <TooltipPopup>{topic}</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
        <span className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
          {placement === "panel" ? (
            <>
              {reader.canMarkUnseen ? (
                <IconAction label={gt("Mark as unread")} onClick={markUnseen}>
                  <MailIcon aria-hidden className="size-3.5" />
                </IconAction>
              ) : null}
              {permalink === null ? null : (
                <IconAction label={gt("Open in Slack")} href={permalink}>
                  <ExternalLinkIcon aria-hidden className="size-3.5" />
                </IconAction>
              )}
            </>
          ) : (
            actions("header")
          )}
        </span>
      </div>
      {reconnecting ? (
        <div className="shrink-0 px-2 pb-1.5">
          <SlackReconnectingBanner />
        </div>
      ) : null}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain",
          placement === "page" ? "px-3 pb-6 sm:px-12" : "px-4 pb-3",
        )}
      >
        <div className={cn("flex flex-1 flex-col", placement === "page" && "chat-content-lane")}>
          {failure === null ? messageBody() : failureBody(failure)}
        </div>
      </div>
      {showComposer ? (
        <SlackComposer
          placement={placement}
          isThread={isThread}
          recipient={title}
          items={outbox.items}
          onSend={outbox.send}
          onRetry={outbox.retry}
          onDiscard={outbox.discard}
        />
      ) : null}
      {placement === "panel" ? (
        <footer className="shrink-0 border-t border-border/60 px-3 py-2.5 empty:hidden">
          {actions("footer")}
        </footer>
      ) : null}
    </div>
  );
}
