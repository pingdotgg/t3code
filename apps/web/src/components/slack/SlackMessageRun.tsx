import type {
  EnvironmentId,
  SlackConversationRef,
  SlackConversationSummary,
  SlackMessage,
  SlackReaction,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  LinkIcon,
  PaperclipIcon,
  ReplyIcon,
} from "lucide-react";
import { createContext, use, type JSX, type ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";
import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatShortTimestamp } from "~/timestampFormat";

import { PersonAvatar, PersonAvatarStack } from "../people/PersonAvatar";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SlackMentionButton } from "./mention/SlackMentionButton";
import { slackEmojiText } from "./slackEmoji";
import { SlackMessageText } from "./SlackMessageText";
import {
  isSlackThreadParent,
  slackMessageUrl,
  type SlackReaderItem,
} from "./slackMessageRuns.logic";
import { safeLinkUrl } from "./slackMrkdwn";
import type { SlackOutboxState } from "./slackOutbox.logic";
import { slackTsToIso } from "./slackPresentation.logic";

/** What a run's messages need from the open conversation: mention names, links and the mention flow. */
export interface SlackMessageRunScope {
  readonly environmentId: EnvironmentId;
  readonly conversation: SlackConversationRef;
  readonly summary: SlackConversationSummary | undefined;
  readonly mentionNames: ReadonlyMap<string, string>;
}

export const SlackMessageRunScopeContext = createContext<SlackMessageRunScope | null>(null);

// The pill geometry of the pull request reaction bar, which is bound to GitHub's reaction set.
const REACTION_PILL_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-xs";

function MessageTime({ message, className }: { message: SlackMessage; className?: string }) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const iso = slackTsToIso(message.ts);
  return (
    <time
      dateTime={iso}
      className={cn("shrink-0 text-xs tabular-nums text-muted-foreground", className)}
    >
      {formatShortTimestamp(iso, timestampFormat)}
    </time>
  );
}

function Reactions({ reactions }: { reactions: ReadonlyArray<SlackReaction> }) {
  const gt = useGT();
  const shown = reactions.filter((reaction) => reaction.count > 0);
  if (shown.length === 0) return null;
  return (
    <ul aria-label={gt("Reactions")} className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
      {shown.map((reaction) => {
        const emoji = slackEmojiText(reaction.name);
        return (
          <li
            key={reaction.name}
            aria-label={
              reaction.mine
                ? gt("{emoji} {count}, You reacted", { emoji, count: reaction.count })
                : gt("{emoji} {count}", { emoji, count: reaction.count })
            }
            className={cn(
              REACTION_PILL_CLASS,
              reaction.mine
                ? "border-primary/60 bg-primary/10 text-foreground"
                : "border-border/70 bg-muted/40 text-muted-foreground",
            )}
          >
            <span aria-hidden>{emoji}</span>
            <span aria-hidden className="tabular-nums">
              {reaction.count}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function ThreadSummary({ message, onOpen }: { message: SlackMessage; onOpen: () => void }) {
  const gt = useGT();
  const count = message.replyCount ?? 0;
  const lastReply = useRelativeTimeState(
    message.latestReplyTs === undefined ? null : slackTsToIso(message.latestReplyTs),
  );
  const people = (message.replyPeople ?? []).map((person, index) => ({
    key: person.id ?? `${index}:${person.name ?? ""}`,
    name: person.name,
    imageUrl: person.avatarUrl,
  }));
  const replies = gt("{count, plural, one {# reply} other {# replies}}", { count });
  const last =
    lastReply.status === "relative" ? gt("Last reply {time}", { time: lastReply.label }) : null;
  return (
    <Button
      variant="ghost"
      size="xs"
      className="-ms-1.5 mt-1 self-start"
      aria-label={last === null ? replies : `${replies} · ${last}`}
      onClick={onOpen}
    >
      <PersonAvatarStack people={people} max={3} size="xs" />
      <span>{replies}</span>
      {last === null ? null : (
        <span aria-hidden className="font-normal text-muted-foreground">
          · {last}
        </span>
      )}
    </Button>
  );
}

function ActionButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button size="icon-xs" variant="ghost-muted" aria-label={label} onClick={onClick} />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function MessageActions({
  message,
  onReplyInThread,
}: {
  message: SlackMessage;
  onReplyInThread: ((message: SlackMessage) => void) | undefined;
}) {
  const gt = useGT();
  const scope = use(SlackMessageRunScopeContext);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const link = scope === null ? null : slackMessageUrl(scope.conversation.channelId, message);
  const threadTs =
    scope?.conversation.threadTs ??
    message.threadTs ??
    (isSlackThreadParent(message) ? message.ts : undefined);
  const mentionRef: SlackConversationRef | null =
    scope === null
      ? null
      : threadTs === undefined
        ? { channelId: scope.conversation.channelId }
        : { channelId: scope.conversation.channelId, threadTs };
  if (onReplyInThread === undefined && link === null) return null;

  return (
    <div className="dropdown-glass absolute -top-1 end-1 flex items-center gap-0.5 rounded-lg p-0.5 opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100">
      {onReplyInThread === undefined ? null : (
        <ActionButton label={gt("Reply in thread")} onClick={() => onReplyInThread(message)}>
          <ReplyIcon aria-hidden className="size-3.5" />
        </ActionButton>
      )}
      {link === null ? null : (
        <ActionButton
          label={isCopied ? gt("Link copied") : gt("Copy link")}
          onClick={() => copyToClipboard(link, undefined)}
        >
          {isCopied ? (
            <CheckIcon aria-hidden className="size-3.5" />
          ) : (
            <LinkIcon aria-hidden className="size-3.5" />
          )}
        </ActionButton>
      )}
      {scope === null || scope.summary === undefined || mentionRef === null ? null : (
        <SlackMentionButton
          environmentId={scope.environmentId}
          conversation={mentionRef}
          summary={scope.summary}
          permalink={link}
          variant="icon"
        />
      )}
    </div>
  );
}

/** Where one of the viewer's own messages is on its way to Slack. */
export function SlackDeliveryLine({ state }: { state: SlackOutboxState }) {
  const gt = useGT();
  if (state === "failed" || state === "unconfirmed") {
    return (
      <Badge variant="error" size="sm" className="mt-1 self-start">
        <CircleAlertIcon aria-hidden />
        {gt("Not sent")}
      </Badge>
    );
  }
  const Icon = state === "sending" ? ClockIcon : CheckIcon;
  return (
    <span role="status" className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
      <Icon aria-hidden className="size-3" />
      {state === "sending" ? gt("Sending") : gt("Sent")}
    </span>
  );
}

function MessageFiles({ files }: { files: SlackMessage["files"] }) {
  if (files.length === 0) return null;
  return (
    <ul className="mt-1 flex flex-col gap-0.5">
      {files.map((file) => (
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
  );
}

export function SlackMessageRun({
  run,
  viewerId,
  placement,
  onReplyInThread,
  renderDelivery,
  unposted,
}: {
  run: Extract<SlackReaderItem, { kind: "run" }>;
  viewerId: string | undefined;
  placement: "page" | "panel";
  onReplyInThread?: (message: SlackMessage) => void;
  renderDelivery?: (message: SlackMessage) => ReactNode;
  /** A message only this client has: it is dimmed while sending and offers no message actions. */
  unposted?: (message: SlackMessage) => "sending" | "not-sent" | undefined;
}): JSX.Element {
  const gt = useGT();
  const scope = use(SlackMessageRunScopeContext);
  const name = run.author?.name ?? null;
  return (
    <div data-slack-run className={cn("flex flex-col", placement === "page" ? "pt-3" : "pt-2")}>
      {run.messages.map((message, index) => {
        const first = index === 0;
        // Delivery state belongs to the viewer's own sends; another person's message never has one.
        const ownMessage =
          viewerId === undefined ||
          message.author?.id === undefined ||
          message.author.id === viewerId;
        const local = ownMessage ? unposted?.(message) : undefined;
        return (
          <article
            key={message.ts}
            className={cn(
              "group/message relative -mx-2 flex gap-3 rounded-lg px-2 py-0.5 hover:bg-accent/40 focus-within:bg-accent/40",
              local === "sending" && "[&_.chat-markdown]:opacity-70",
            )}
          >
            {first ? (
              <PersonAvatar
                name={name}
                imageUrl={run.author?.avatarUrl}
                size="lg"
                className="mt-0.5"
              />
            ) : (
              <span className="flex w-8 shrink-0 justify-end pt-1">
                <MessageTime
                  message={message}
                  className="text-2xs opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100"
                />
              </span>
            )}
            <div className="flex min-w-0 flex-1 flex-col">
              {first ? (
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-sm font-medium text-foreground">
                    {name ?? gt("Unknown person")}
                  </span>
                  <MessageTime message={message} />
                </div>
              ) : null}
              <SlackMessageText
                text={message.text}
                {...(scope === null ? {} : { mentionNames: scope.mentionNames })}
              />
              <MessageFiles files={message.files} />
              {message.reactions === undefined ? null : <Reactions reactions={message.reactions} />}
              {onReplyInThread !== undefined && isSlackThreadParent(message) ? (
                <ThreadSummary message={message} onOpen={() => onReplyInThread(message)} />
              ) : null}
              {renderDelivery !== undefined && ownMessage ? renderDelivery(message) : null}
            </div>
            {local === undefined ? (
              <MessageActions message={message} onReplyInThread={onReplyInThread} />
            ) : null}
          </article>
        );
      })}
    </div>
  );
}
