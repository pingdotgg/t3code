import {
  SLACK_DEFAULT_COMMAND,
  slackConversationKey,
  slackWebUrl,
  type EnvironmentId,
  type SlackConversationRef,
  type SlackConversationSummary,
  type SlackMessage,
  type SlackRow,
} from "@t3tools/contracts";
import { useGT, plural, part } from "gt-react";
import { ArrowLeftIcon, ExternalLinkIcon, MailIcon, PaperclipIcon } from "lucide-react";
import type { ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatShortTimestamp } from "~/timestampFormat";

import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SlackConversationActions } from "./SlackConversationActions";
import { SlackNotConnectedState, SlackReconnectingBanner } from "./SlackConnectionStates";
import { SlackMessageText } from "./SlackMessageText";
import { safeLinkUrl } from "./slackMrkdwn";
import { slackMentionNames, slackPersonInitials, slackTsToIso } from "./slackPresentation.logic";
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
      return summary.name ?? row?.author?.name ?? gt`Direct message`;
    case "group-dm":
      return summary.name ?? gt`Group message`;
  }
}

function conversationKindLabel(
  gt: Gt,
  ref: SlackConversationRef,
  summary: SlackConversationSummary | undefined,
): string {
  if (ref.threadTs !== undefined) return gt`Thread`;
  switch (summary?.kind) {
    case undefined:
      return "";
    case "dm":
      return gt`Direct message`;
    case "group-dm":
      return gt`Group message`;
    case "channel":
    case "private-channel":
      return gt`Channel`;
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

function MessageRow({
  message,
  mentionNames,
}: {
  readonly message: SlackMessage;
  readonly mentionNames: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const name = message.author?.name ?? null;
  return (
    <article className="flex gap-2.5 py-2">
      <span
        aria-hidden
        className="mt-0.5 flex size-6 shrink-0 select-none items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground"
      >
        {slackPersonInitials(name)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm font-medium text-foreground">
            {name ?? gt`Unknown person`}
          </span>
          <time
            dateTime={slackTsToIso(message.ts)}
            className="shrink-0 text-2xs tabular-nums text-muted-foreground"
          >
            {formatShortTimestamp(slackTsToIso(message.ts), timestampFormat)}
          </time>
        </div>
        <SlackMessageText text={message.text} mentionNames={mentionNames} />
        {message.files.length > 0 ? (
          <ul className="mt-1 flex flex-col gap-0.5">
            {message.files.map((file) => (
              <li
                key={`${file.permalink ?? ""}${file.name}`}
                className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
              >
                <PaperclipIcon aria-hidden className="size-3.5 shrink-0" />
                {file.permalink !== undefined && safeLinkUrl(file.permalink) !== null ? (
                  <a
                    href={file.permalink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="truncate underline-offset-2 hover:text-foreground hover:underline"
                  >
                    {file.name}
                  </a>
                ) : (
                  <span className="truncate">{file.name}</span>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </article>
  );
}

function NewMessagesDivider({
  count,
  thread,
}: {
  readonly count: number;
  readonly thread: boolean;
}) {
  const gt = useGT();
  return (
    <div role="separator" className="flex items-center gap-2 py-1.5 text-2xs text-muted-foreground">
      <span className="shrink-0">
        {thread
          ? gt`${plural({ count }, { one: part`${{ count }} new reply`, other: part`${{ count }} new replies` })}`
          : gt`${plural({ count }, { one: part`${{ count }} new message`, other: part`${{ count }} new messages` })}`}
      </span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}

function MessageSkeletonRow({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex gap-2.5 py-2">
      <Skeleton shape="pill" className="mt-0.5 size-6 shrink-0" />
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
  const reader = useSlackConversation(environmentId, conversationRef);
  const { conversation, messages, divider, failure } = reader;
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
  const kind = conversationKindLabel(gt, conversationRef, summary);
  const reconnecting =
    placement === "panel" && status?._tag === "reconnecting" && status.userId !== undefined;
  const viewerId =
    status !== undefined && status._tag !== "not-connected" ? status.userId : undefined;
  const mentionNames = slackMentionNames(
    messages,
    viewerId === undefined ? undefined : { id: viewerId, label: gt`you` },
  );

  const markUnseen = () => {
    void reader.markUnseen();
    if (placement === "panel") onBack?.();
  };
  const markUnseenAction = reader.canMarkUnseen ? (
    <IconAction label={gt`Mark as unread`} onClick={markUnseen}>
      <MailIcon aria-hidden className="size-3.5" />
    </IconAction>
  ) : null;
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
      />
    );
  const retryButton = (
    <Button
      size="sm"
      variant="outline"
      disabled={reader.isPending && !reader.slow}
      onClick={reader.retry}
    >
      {gt`Try again`}
    </Button>
  );

  const failureBody = (current: SlackConversationFailure): ReactNode => {
    switch (current.reason) {
      case "not-found":
        return <ReaderMessage title={gt`Can't show this here`} />;
      case "rate-limited":
        return (
          <ReaderMessage
            title={
              current.retryAfterSeconds === undefined
                ? gt`Slack is busy. Try again in a moment.`
                : gt`Slack is busy. Try again in ${plural({ count: current.retryAfterSeconds }, { one: part`${{ count: current.retryAfterSeconds }} second`, other: part`${{ count: current.retryAfterSeconds }} seconds` })}.`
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
      default:
        return <ReaderMessage title={gt`Couldn't load this conversation`} action={retryButton} />;
    }
  };

  const messageBody = (): ReactNode => {
    if (conversation === null) {
      return reader.slow ? (
        <ReaderMessage title={gt`Slack is busy. Try again in a moment.`} action={retryButton} />
      ) : (
        <MessageSkeleton />
      );
    }
    if (messages.length === 0) {
      return <ReaderMessage title={gt`No messages yet`} />;
    }
    const more =
      reader.nextCursor === undefined ? null : (
        <Button
          size="xs"
          variant="ghost-muted"
          className="self-center"
          disabled={reader.loadingMore}
          onClick={() => void reader.loadMore()}
        >
          {isThread ? gt`Show more replies` : gt`Show earlier messages`}
        </Button>
      );
    return (
      <div className="flex flex-col">
        {isThread ? null : more}
        {messages.map((message, index) => (
          <div key={message.ts}>
            {divider?.index === index ? (
              <NewMessagesDivider count={divider.count} thread={isThread} />
            ) : null}
            <MessageRow message={message} mentionNames={mentionNames} />
          </div>
        ))}
        {isThread ? more : null}
      </div>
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
          "flex min-h-11 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 py-1",
          placement === "page" ? "px-4" : "px-2",
        )}
      >
        {placement === "panel" && onBack !== undefined ? (
          <IconAction label={gt`Back`} onClick={onBack}>
            <ArrowLeftIcon aria-hidden className="size-3.5" />
          </IconAction>
        ) : null}
        <div className="flex min-w-24 flex-1 basis-0 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="min-w-0 truncate text-sm font-medium text-foreground">{title}</h2>
            {kind === title ? null : (
              <span className="shrink-0 text-xs text-muted-foreground">{kind}</span>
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
          {markUnseenAction}
          {placement === "panel" ? (
            permalink === null ? null : (
              <IconAction label={gt`Open in Slack`} href={permalink}>
                <ExternalLinkIcon aria-hidden className="size-3.5" />
              </IconAction>
            )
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
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 pb-3">
        {failure === null ? messageBody() : failureBody(failure)}
      </div>
      {placement === "panel" ? (
        <footer className="shrink-0 border-t border-border/60 px-3 py-2.5 empty:hidden">
          {actions("footer")}
        </footer>
      ) : null}
    </div>
  );
}
