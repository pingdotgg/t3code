import { type BotWriteWindowChoice } from "@t3tools/contracts/bots";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TeamRelayAttachment,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayReaction,
  teamRelayForwardComment,
} from "@t3tools/contracts/teamRelayChat";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  AlarmClockIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  ImageIcon,
  EyeOffIcon,
  ForwardIcon,
  LinkIcon,
  MessageSquareReplyIcon,
  PencilIcon,
  BookmarkIcon,
  BookmarkMinusIcon,
  PinIcon,
  PinOffIcon,
  TextSelectIcon,
  Trash2Icon,
} from "lucide-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { pingGroupHighlights } from "@t3tools/client-runtime/state/ping-mentions";
import { markPingKeywords } from "@t3tools/client-runtime/state/ping-notify";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { buildThreadRouteParams } from "~/threadRoutes";
import { cn } from "~/lib/utils";
import { PingMarkdown } from "./ping/PingEmojiAdminImages";
import { PingMessageButtons } from "./ping/PingMessageButtons";
import { usePingKeywords } from "./ping/PingNotifyKeywords";
import { useWriteWindowLabels } from "../bots/writeWindowLabels";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { useMediaActions } from "../media/MediaActions";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { TeamRelayAttachments, type TeamRelayImagePreviewSource } from "./TeamRelayAttachments";
import { TeamRelayAvatar } from "./TeamRelayAvatar";
import { TeamRelayInviteCard, type TeamRelayInviteHandlers } from "./TeamRelayInviteCard";
import { TeamRelayForwardCard } from "./TeamRelayForwardCard";
import { useOpenTeamRelayProfile } from "./TeamRelayProfile";
import {
  RELAY_MESSAGE_TEXT,
  TeamRelayReactions,
  TeamRelayThreadSummary,
} from "./TeamRelayMessageParts";
import { PingThreadsFollow, type PingThreadContext } from "./ping/PingThreadsFollow";
import { TeamRelayReactionPicker } from "./TeamRelayReactionPicker";
import {
  PingLinkPreviews,
  PingLinkPreviewsMenuItem,
  type PingLinkPreviewSource,
} from "./ping/PingLinkPreviews";
import { personOf } from "./teamRelayAvatar.logic";
import {
  displayName,
  QUICK_REACTIONS,
  splitMentions,
  type TeamRelayMessageItem,
} from "./teamRelayChat.logic";

const RELAY_MARKDOWN = { userMessage: true, githubEmoji: true };

/**
 * Mentions read as links on any row surface, including the mention wash; a mention of me is a
 * warm chip instead. Code blocks sit on the raised Messaging surface.
 */
const MARKDOWN_CLASSES = cn(
  "min-w-0 break-words",
  RELAY_MESSAGE_TEXT,
  "[&_mark]:rounded-sm [&_mark]:bg-info/10 [&_mark]:px-0.5 [&_mark]:font-medium [&_mark]:text-info-foreground",
  "[&_mark[data-self]]:bg-messaging-mention-me [&_mark[data-self]]:font-semibold [&_mark[data-self]]:text-foreground",
  "[--code-background:var(--messaging-elevated)] [&_pre]:max-w-3xl",
);

/** Phones and narrow windows have no floating toolbar; a long press opens the row's menu. */
const LONG_PRESS_MS = 500;

/**
 * What the row's own menu acts on, captured when it opens: the point or row it opens at, text
 * selected inside the message, and the image under the pointer.
 */
interface RowMenu {
  readonly anchor: HTMLElement | { readonly getBoundingClientRect: () => DOMRect };
  readonly selection: string;
  readonly image: { readonly name: string; readonly src: string } | null;
}

function selectionWithin(row: HTMLElement): string {
  const selection = getSelection();
  if (!selection || selection.isCollapsed) return "";
  const { anchorNode, focusNode } = selection;
  if (!anchorNode || !focusNode || !row.contains(anchorNode) || !row.contains(focusNode)) return "";
  return selection.toString();
}

function imageAt(target: EventTarget | null): RowMenu["image"] {
  const frame = target instanceof Element ? target.closest("[data-relay-image]") : null;
  const src = frame?.querySelector("img")?.src;
  return frame && src ? { name: frame.getAttribute("data-relay-image") ?? "", src } : null;
}

export interface TeamRelayMessageCapabilities {
  readonly reply: boolean;
  readonly react: boolean;
  /** Edit and remove: only the author, and never in a confidential DM or shared thread. */
  readonly edit: boolean;
  readonly pin: boolean;
  readonly markUnread: boolean;
  /** Copy the message into another conversation; never from a confidential DM. */
  readonly forward: boolean;
  /** Highlight `@channel`, `@here`, `@everyone` and user groups. */
  readonly groupMentions?: boolean;
}

export interface TeamRelayMessageHandlers {
  readonly onBotAction?: (eventId: string, button: string) => void;
  readonly pingThread?: PingThreadContext;
  readonly isSaved?: (message: TeamRelayChatMessage) => boolean;
  readonly onRemind?: (message: TeamRelayChatMessage) => void;
  readonly onSave?: (message: TeamRelayChatMessage) => void;
  readonly messageLink: (message: TeamRelayChatMessage) => string;
  readonly onReply: (messageId: string, invoker: HTMLElement | null) => void;
  readonly onEdit: (message: TeamRelayChatMessage) => void;
  readonly onRemove: (message: TeamRelayChatMessage) => void;
  readonly onReact: (
    message: TeamRelayChatMessage,
    emoji: string,
    mine?: TeamRelayReaction,
  ) => void;
  readonly onPin: (message: TeamRelayChatMessage, pinned: boolean) => void;
  readonly onMarkUnread: (messageId: string) => void;
  readonly onForward: (message: TeamRelayChatMessage) => void;
  readonly onDownload: (attachment: TeamRelayAttachment) => void;
  readonly filesEnabled?: boolean | undefined;
  readonly onPreviewFile?: ((attachment: TeamRelayAttachment) => void) | undefined;
  readonly onShareFile?: ((attachment: TeamRelayAttachment) => void) | undefined;
  /** Wraps an author's avatar or name so a click opens their profile. */
  readonly renderPerson?: (pubkey: string, children: ReactElement) => ReactElement;
  /** Inline previews of image attachments; without it every file shows as a card. */
  readonly imagePreviews?: TeamRelayImagePreviewSource;
  /** Previews of the pages messages link to; without it links show as they are. */
  readonly linkPreviews?: PingLinkPreviewSource | undefined;
  readonly onAnswer: (
    approval: NonNullable<TeamRelayChatMessage["approval"]>,
    decision: "accept" | "decline",
    /** An operator's Yes that also lets their further writes on the bot skip asking for a while. */
    writeWindow?: BotWriteWindowChoice,
  ) => void;
  readonly onOpenThread: (groupId: string) => void;
  /** Thread invite cards; without it a card shows its state but no buttons. */
  readonly invites?: TeamRelayInviteHandlers;
}

function AgentBadge() {
  return (
    <Badge variant="outline" size="sm">
      <span className="font-semibold text-messaging-muted uppercase tracking-wide">
        <T context="label on a chat message an AI agent sent for a person">Sent by agent</T>
      </span>
    </Badge>
  );
}

/** Yes/No, or for a team bot's operator, Allow once, a few write windows, and No. */
function TeamRelayApprovalButtons({
  approval,
  disabled,
  onAnswer,
}: {
  readonly approval: NonNullable<TeamRelayChatMessage["approval"]>;
  readonly disabled: boolean;
  readonly onAnswer: TeamRelayMessageHandlers["onAnswer"];
}) {
  const gt = useGT();
  const labels = useWriteWindowLabels();
  const windows = approval.writeWindows ?? [];
  if (windows.length === 0) {
    return (
      <div className="mt-1 flex gap-1">
        {(["accept", "decline"] as const).map((decision) => (
          <Button
            key={decision}
            size="xs"
            variant={decision === "accept" ? "default" : "outline"}
            disabled={disabled}
            onClick={() => onAnswer(approval, decision)}
          >
            {decision === "accept" ? gt`Yes` : gt`No`}
          </Button>
        ))}
      </div>
    );
  }
  return (
    <div className="mt-1 flex flex-wrap gap-1" role="group" aria-label={gt`Answer the bot`}>
      {windows.map((choice) => (
        <Button
          key={choice}
          size="xs"
          variant={choice === "once" ? "default" : "outline"}
          disabled={disabled}
          onClick={() => onAnswer(approval, "accept", choice === "once" ? undefined : choice)}
        >
          {labels.choice(choice)}
        </Button>
      ))}
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        onClick={() => onAnswer(approval, "decline")}
      >
        {gt`No`}
      </Button>
    </div>
  );
}

export function TeamRelayMessageRow({
  item,
  overview,
  thread,
  compact = false,
  recentReplies,
  can,
  handlers,
  highlighted,
  busy,
  receipt,
}: {
  readonly item: TeamRelayMessageItem;
  readonly overview: TeamRelayChatOverview;
  /** A follow-up from the same author: no avatar or name, its time in the gutter on hover. */
  readonly compact?: boolean;
  readonly recentReplies?: readonly TeamRelayChatMessage[] | undefined;
  /** Shown under a thread's first message in the channel; null inside the thread itself. */
  /** The reply count and the day it is now, for a thread root; null otherwise. */
  readonly thread: { readonly count: number; readonly today: Date } | null;
  readonly can: TeamRelayMessageCapabilities;
  readonly handlers: TeamRelayMessageHandlers;
  readonly highlighted: boolean;
  readonly busy: boolean;
  /** The read receipt, when this is this person's last message. */
  readonly receipt?: ReactNode;
}) {
  const gt = useGT();
  const message = item.message;
  const forwarded = item.removed ? undefined : message.forwarded;
  // An invite shows as its card; its text body is only the note, when there is one.
  const text = message.threadInvite
    ? (message.threadInvite.note ?? "")
    : forwarded
      ? teamRelayForwardComment(message.content)
      : message.sentByWebhook
        ? message.content.replace(/^\*\*Webhook\*\* · /, "")
        : message.content;
  const react = (emoji: string) =>
    handlers.onReact(
      message,
      emoji,
      message.reactions?.find((r) => r.emoji === emoji && r.myEventId),
    );
  const own = message.author === overview.me;
  const author = personOf(message.author, overview.people);
  const name = displayName(message.author, overview.people);
  const person = (children: ReactElement) =>
    handlers.renderPerson ? handlers.renderPerson(message.author, children) : children;
  const openProfile = useOpenTeamRelayProfile();
  const mentionedBy = (text: string) =>
    message.mentions?.find((key) => `@${displayName(key, overview.people)}` === text);
  const botThread = message.botThread;
  const canOpenBotThread =
    botThread !== undefined && overview.channels.some((c) => c.groupId === botThread);
  // The bot's host accepts only the asker's answer; everyone else sees the buttons disabled.
  const asker = message.approval?.askers.includes(overview.me) === true;
  const time = new Date(message.createdAt * 1000);
  const timeLabel = time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const groups = can.groupMentions ? pingGroupHighlights(message, overview) : [];
  const words = usePingKeywords();
  const mine = own || author?.sameAs === overview.me;
  const keywords = !mine && words?.matches(message.content) ? words : null;
  const mentioned =
    !item.removed &&
    (message.mentions?.includes(overview.me) ||
      groups.some((group) => group.self) ||
      keywords !== null);
  const hasMenu =
    !item.removed &&
    (can.reply || can.react || can.pin || can.markUnread || can.forward || (own && can.edit));
  const rowRef = useRef<HTMLDivElement>(null);
  const [rowMenu, setRowMenu] = useState<RowMenu | null>(null);
  const openRowMenu = (anchor: RowMenu["anchor"], target: EventTarget | null) => {
    const row = rowRef.current;
    if (!row) return;
    setRowMenu({ anchor, selection: selectionWithin(row), image: imageAt(target) });
  };
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const cancelPress = () => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  };
  const startPress = (event: ReactPointerEvent) => {
    if (item.removed || event.pointerType !== "touch") return;
    const target = event.target;
    cancelPress();
    press.current = {
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        press.current = null;
        if (rowRef.current) openRowMenu(rowRef.current, target);
      }, LONG_PRESS_MS),
    };
  };
  const toolbar = hasMenu ? (
    <MessageToolbar
      message={message}
      own={own}
      can={can}
      busy={busy}
      handlers={handlers}
      onReact={react}
    />
  ) : null;
  const navigate = useNavigate();
  // Only the author's own environment holds the agent's thread, so only they get a link.
  const agentThread =
    own && message.sentByAgent?.environmentId && message.sentByAgent.threadId
      ? {
          environmentId: EnvironmentId.make(message.sentByAgent.environmentId),
          threadId: ThreadId.make(message.sentByAgent.threadId),
        }
      : null;
  const meta = (
    <>
      {message.sentByWebhook && !item.removed ? (
        <Badge variant="outline" size="sm" className="self-center">
          <T>Webhook</T>
        </Badge>
      ) : null}
      {message.sentByAgent && !item.removed ? (
        <SharedTooltipTrigger
          variant="inverted"
          label={agentThread ? gt`Open the agent's thread` : gt`An agent sent this for its author`}
          render={
            agentThread ? (
              <button
                type="button"
                className="self-center"
                aria-label={gt`Open the agent's thread`}
                onClick={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(agentThread),
                  })
                }
              />
            ) : (
              <span className="self-center" />
            )
          }
        >
          <AgentBadge />
        </SharedTooltipTrigger>
      ) : null}
      {message.edited && !item.removed ? (
        <span className="text-messaging-muted text-xs">{gt`(edited)`}</span>
      ) : null}
      {message.pinned && !item.removed ? (
        <PinIcon
          aria-label={gt`Pinned`}
          className="size-3 shrink-0 self-center text-messaging-muted"
        />
      ) : null}
    </>
  );

  return (
    <div
      ref={rowRef}
      data-message-id={message.id}
      data-relay-row
      className={cn(
        // The row the toolbar or menu acts on stays filled while its menu or picker is open.
        "group/message relative flex gap-2 px-3 hover:bg-messaging-row-hover has-[:focus-visible]:bg-messaging-row-hover has-[[data-popup-open]]:bg-messaging-row-hover @md/pane:px-5",
        compact ? "py-0.5" : "pt-2 pb-1",
        mentioned &&
          "bg-messaging-mention hover:bg-messaging-mention-me/60 has-[:focus-visible]:bg-messaging-mention-me/60 has-[[data-popup-open]]:bg-messaging-mention-me/60",
        highlighted && "bg-warning-surface ring-1 ring-warning/40 ring-inset",
        rowMenu && (mentioned ? "bg-messaging-mention-me/60" : "bg-messaging-row-hover"),
      )}
      // Focusable so Shift+F10 or the context-menu key can open its menu; not a tab stop.
      tabIndex={-1}
      onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        // React bubbles events out of portalled popups; only keys pressed in the row count.
        if (item.removed || rowMenu || !event.currentTarget.contains(event.target as Node)) return;
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        openRowMenu(event.currentTarget, event.target);
      }}
      onPointerDown={startPress}
      onPointerMove={(event) => {
        const start = press.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10)
          cancelPress();
      }}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onContextMenu={(event) => {
        if (item.removed || !event.currentTarget.contains(event.target as Node)) return;
        // A link keeps the native menu, which can copy its address.
        if (event.target instanceof Element && event.target.closest("a[href]")) return;
        // Cancelling it keeps the browser's and Electron's native menus from opening too.
        event.preventDefault();
        cancelPress();
        if (rowMenu) return;
        // The context-menu key reports no pointer position: open at the row instead.
        const { clientX: x, clientY: y } = event;
        openRowMenu(
          x === 0 && y === 0
            ? event.currentTarget
            : { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) },
          event.target,
        );
      }}
    >
      <div className="flex w-8 shrink-0 justify-center @md/pane:w-9">
        {compact ? (
          <time
            dateTime={time.toISOString()}
            className="pt-0.5 text-2xs text-messaging-muted leading-5.5 tabular-nums opacity-0 group-has-[:focus-visible]/message:opacity-100 group-hover/message:opacity-100"
          >
            {timeLabel.replace(/\s?[AP]M$/iu, "")}
          </time>
        ) : (
          person(
            <TeamRelayAvatar
              pubkey={message.author}
              people={overview.people}
              size={36}
              className="mt-0.5 size-8 @md/pane:size-9"
            />,
          )
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {compact ? (
          <>
            <span className="sr-only">{name}</span>
            {toolbar}
          </>
        ) : (
          <div className="flex min-w-0 items-baseline gap-2">
            {person(
              <span className={cn("truncate font-bold text-foreground", RELAY_MESSAGE_TEXT)}>
                {name}
              </span>,
            )}
            {author?.bot ? (
              <Badge variant="outline" size="sm" className="self-center">
                <span className="font-semibold text-messaging-muted uppercase tracking-wide">
                  <T context="noun, an AI bot">Bot</T>
                </span>
              </Badge>
            ) : null}
            <time className="shrink-0 text-messaging-muted text-xs" dateTime={time.toISOString()}>
              {timeLabel}
            </time>
            {meta}
            {toolbar}
          </div>
        )}
        {item.removed ? (
          <p className="text-messaging-muted text-sm italic">
            {own
              ? gt`You removed this message. Others can't see it.`
              : gt`This message was removed.`}
          </p>
        ) : text === "" ? null : (
          <div
            className="contents"
            onClick={
              openProfile && message.mentions?.length
                ? (event) => {
                    const mark = (event.target as Element).closest?.("mark");
                    const mentioned = mark ? mentionedBy(mark.textContent ?? "") : undefined;
                    if (mentioned) openProfile(mentioned);
                  }
                : undefined
            }
          >
            <PingMarkdown
              text={text}
              cwd={undefined}
              lineBreaks
              parseRawHtml={false}
              renderInsights={false}
              extensions={
                message.mentions?.length || groups.length > 0 || keywords
                  ? {
                      userMessage: true,
                      githubEmoji: true,
                      splitMentions: (text) => {
                        const parts = splitMentions(
                          text,
                          message.mentions,
                          overview.people,
                          overview.me,
                          groups,
                        );
                        return keywords ? markPingKeywords(parts, keywords) : parts;
                      },
                    }
                  : RELAY_MARKDOWN
              }
              className={MARKDOWN_CLASSES}
            />
          </div>
        )}
        {compact && (message.edited || message.pinned || message.sentByWebhook) && !item.removed ? (
          <div className="flex items-center gap-2">{meta}</div>
        ) : null}
        {!item.removed && message.threadInvite ? (
          <TeamRelayInviteCard
            message={message}
            invite={message.threadInvite}
            overview={overview}
            handlers={handlers.invites}
            busy={busy}
          />
        ) : null}
        {!item.removed &&
        !message.edited &&
        message.buttons &&
        author?.bot &&
        handlers.onBotAction ? (
          <PingMessageButtons
            buttons={message.buttons}
            people={overview.people}
            disabled={busy || !can.react}
            onPick={(button) => handlers.onBotAction?.(message.id, button)}
          />
        ) : null}
        {!item.removed && message.approval !== undefined ? (
          <TeamRelayApprovalButtons
            approval={message.approval}
            disabled={busy || !asker}
            onAnswer={handlers.onAnswer}
          />
        ) : null}
        {!item.removed && canOpenBotThread ? (
          <div>
            <Button size="xs" variant="link" onClick={() => handlers.onOpenThread(botThread)}>
              <T>Open the bot's thread</T>
            </Button>
          </div>
        ) : null}
        {forwarded ? (
          <TeamRelayForwardCard
            forward={forwarded}
            attachments={message.attachments}
            overview={overview}
            handlers={handlers}
          />
        ) : null}
        {!item.removed && !forwarded && message.attachments.length > 0 ? (
          <TeamRelayAttachments
            attachments={message.attachments}
            onDownload={handlers.onDownload}
            previews={handlers.imagePreviews}
            filesEnabled={handlers.filesEnabled}
            onPreview={handlers.onPreviewFile}
            onShare={handlers.onShareFile}
          />
        ) : null}
        {!item.removed && handlers.linkPreviews ? (
          <PingLinkPreviews
            message={message}
            canHide={own && can.edit}
            source={handlers.linkPreviews}
          />
        ) : null}
        {!item.removed && (message.reactions?.length ?? 0) > 0 ? (
          <TeamRelayReactions
            reactions={message.reactions!}
            people={overview.people}
            canReact={can.react}
            busy={busy}
            onToggle={(reaction) =>
              handlers.onReact(message, reaction.emoji, reaction.myEventId ? reaction : undefined)
            }
            onAdd={react}
          />
        ) : null}
        {thread !== null && thread.count > 0 && can.reply ? (
          <TeamRelayThreadSummary
            replyCount={thread.count}
            today={thread.today}
            recentReplies={recentReplies}
            people={overview.people}
            onOpen={(invoker) => handlers.onReply(message.id, invoker)}
          />
        ) : null}
        {receipt}
      </div>
      {rowMenu ? (
        <Menu open onOpenChange={(open) => !open && setRowMenu(null)}>
          <MenuPopup
            anchor={rowMenu.anchor}
            side="bottom"
            align="start"
            sideOffset={rowMenu.anchor instanceof HTMLElement ? -8 : 0}
          >
            <MessageMenuItems
              message={message}
              own={own}
              can={can}
              busy={busy}
              handlers={handlers}
              onReact={react}
              full
              selection={rowMenu.selection}
              image={rowMenu.image}
            />
          </MenuPopup>
        </Menu>
      ) : null}
    </div>
  );
}

/**
 * Floats over the row's top edge. Timeline containers clip paint, so the timeline lifts that
 * clip from the row being hovered or focused (see `TIMELINE_ROW_OVERFLOW`).
 */
function MessageToolbar({
  message,
  own,
  can,
  busy,
  handlers,
  onReact,
}: {
  readonly message: TeamRelayChatMessage;
  readonly own: boolean;
  readonly can: TeamRelayMessageCapabilities;
  readonly busy: boolean;
  readonly handlers: TeamRelayMessageHandlers;
  readonly onReact: (emoji: string) => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <div className="pointer-events-none absolute end-3 -top-5 z-10 flex items-center gap-0.5 rounded-lg border bg-messaging-elevated p-0.5 text-popover-foreground opacity-0 shadow-md group-has-[:focus-visible]/message:pointer-events-auto group-has-[:focus-visible]/message:opacity-100 group-hover/message:pointer-events-auto group-hover/message:opacity-100 has-[[data-popup-open]]:pointer-events-auto has-[[data-popup-open]]:opacity-100 max-sm:hidden @md/pane:end-5 [@media(hover:none)]:hidden">
      {can.react && (
        <>
          {QUICK_REACTIONS.slice(0, 3).map((emoji) => (
            <Button
              key={emoji}
              size="icon"
              variant="ghost"
              disabled={busy}
              aria-label={gt`React with ${{ emoji }}`}
              onClick={() => onReact(emoji)}
            >
              <span aria-hidden className="text-base leading-none">
                {emoji}
              </span>
            </Button>
          ))}
          <TeamRelayReactionPicker onPick={onReact} />
          <ToolbarDivider />
        </>
      )}
      {can.reply && (
        <SharedTooltipTrigger
          variant="inverted"
          label={gt`Reply in thread`}
          render={
            <Button
              size="icon"
              variant="ghost-muted"
              aria-label={gt`Reply in thread`}
              onClick={(event) =>
                handlers.onReply(message.rootId ?? message.id, event.currentTarget)
              }
            >
              <MessageSquareReplyIcon />
            </Button>
          }
        />
      )}
      <SharedTooltipTrigger
        variant="inverted"
        label={gt`Copy link`}
        render={
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={gt`Copy link`}
            onClick={() => copyToClipboard(handlers.messageLink(message), undefined)}
          >
            {isCopied ? <CheckIcon /> : <LinkIcon />}
          </Button>
        }
      />
      {can.forward && (
        <SharedTooltipTrigger
          variant="inverted"
          label={gt`Forward`}
          render={
            <Button
              size="icon"
              variant="ghost-muted"
              aria-label={gt`Forward`}
              onClick={() => handlers.onForward(message)}
            >
              <ForwardIcon />
            </Button>
          }
        />
      )}
      <ToolbarDivider />
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              size="icon"
              variant="ghost-muted"
              aria-label={gt`Message actions`}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MessageMenuItems
            message={message}
            own={own}
            can={can}
            busy={busy}
            handlers={handlers}
            onReact={onReact}
            full={false}
          />
        </MenuPopup>
      </Menu>
    </div>
  );
}

function ToolbarDivider() {
  return <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-messaging-muted/40" />;
}

/**
 * The message's menu. `full` is the row's own menu (right-click, long press, Shift+F10), which
 * also carries the toolbar's reactions, reply and link, and copying the text or an image.
 */
function MessageMenuItems({
  message,
  own,
  can,
  busy,
  handlers,
  onReact,
  full,
  selection = "",
  image = null,
}: {
  readonly message: TeamRelayChatMessage;
  readonly own: boolean;
  readonly can: TeamRelayMessageCapabilities;
  readonly busy: boolean;
  readonly handlers: TeamRelayMessageHandlers;
  readonly onReact: (emoji: string) => void;
  readonly full: boolean;
  readonly selection?: string;
  readonly image?: RowMenu["image"];
}) {
  const gt = useGT();
  const { copyToClipboard } = useCopyToClipboard();
  const hasText = message.content.trim() !== "";
  return (
    <>
      {full && can.react ? (
        <div role="group" aria-label={gt`Quick reactions`} className="flex gap-1">
          {QUICK_REACTIONS.slice(0, 4).map((emoji) => (
            <MenuItem
              key={emoji}
              disabled={busy}
              aria-label={gt`React with ${{ emoji }}`}
              className="flex-1 justify-center"
              onClick={() => onReact(emoji)}
            >
              <span aria-hidden className="text-lg leading-none">
                {emoji}
              </span>
            </MenuItem>
          ))}
        </div>
      ) : null}
      {full && can.reply ? (
        <MenuItem onClick={() => handlers.onReply(message.rootId ?? message.id, null)}>
          <MessageSquareReplyIcon />
          {gt`Reply in thread`}
        </MenuItem>
      ) : null}
      {full ? (
        <MenuItem onClick={() => copyToClipboard(handlers.messageLink(message), undefined)}>
          <LinkIcon />
          <T>Copy link</T>
        </MenuItem>
      ) : null}
      {full && can.forward ? (
        <MenuItem onClick={() => handlers.onForward(message)}>
          <ForwardIcon />
          <T>Forward…</T>
        </MenuItem>
      ) : null}
      {full && (selection || hasText || image) ? <MenuSeparator /> : null}
      {full && selection ? (
        <MenuItem onClick={() => copyToClipboard(selection, undefined)}>
          <TextSelectIcon />
          <T>Copy selection</T>
        </MenuItem>
      ) : null}
      {full && hasText ? (
        <MenuItem onClick={() => copyToClipboard(message.content, undefined)}>
          <CopyIcon />
          <T>Copy text</T>
        </MenuItem>
      ) : null}
      {full && image ? <ImageMenuItems image={image} /> : null}
      {full && (can.pin || can.markUnread || (own && can.edit)) ? <MenuSeparator /> : null}
      {handlers.onRemind ? (
        <MenuItem onClick={() => handlers.onRemind?.(message)}>
          <AlarmClockIcon />
          {gt`Remind me…`}
        </MenuItem>
      ) : null}
      {handlers.pingThread ? (
        <PingThreadsFollow {...handlers.pingThread} rootId={message.rootId ?? message.id} />
      ) : null}
      {handlers.onSave ? (
        <MenuItem onClick={() => handlers.onSave?.(message)}>
          {handlers.isSaved?.(message) ? (
            <>
              <BookmarkMinusIcon />
              {gt`Remove from saved`}
            </>
          ) : (
            <>
              <BookmarkIcon />
              {gt`Save for later`}
            </>
          )}
        </MenuItem>
      ) : null}
      {can.pin ? (
        <MenuItem onClick={() => handlers.onPin(message, !message.pinned)}>
          {message.pinned ? <PinOffIcon /> : <PinIcon />}
          {message.pinned ? gt`Unpin` : gt`Pin to channel`}
        </MenuItem>
      ) : null}
      {can.markUnread ? (
        <MenuItem onClick={() => handlers.onMarkUnread(message.id)}>
          <EyeOffIcon />
          <T>Mark unread from here</T>
        </MenuItem>
      ) : null}
      {own && can.edit ? (
        <>
          <MenuSeparator />
          <MenuItem onClick={() => handlers.onEdit(message)}>
            <PencilIcon />
            <T context="verb, edit a message">Edit</T>
          </MenuItem>
          <PingLinkPreviewsMenuItem message={message} source={handlers.linkPreviews} />
          <MenuItem variant="destructive" onClick={() => handlers.onRemove(message)}>
            <Trash2Icon />
            <T context="verb, remove a message from view">Remove</T>
          </MenuItem>
        </>
      ) : null}
    </>
  );
}

/** Copy and save for the image the row's menu opened on, through the app's media actions. */
function ImageMenuItems({ image }: { readonly image: NonNullable<RowMenu["image"]> }) {
  const m = useMessages();
  const { save, copyImage } = useMediaActions({ kind: "image", name: image.name, src: image.src });
  const run = (action: () => Promise<void>, failure: Msg | string) =>
    void action().catch((error: unknown) =>
      toastManager.add({
        type: "error",
        title: m(failure),
        description: thrownErrorMessage(error, m) ?? m(msg("The media action failed.")),
      }),
    );
  return (
    <>
      <MenuItem onClick={() => run(copyImage, msg("Could not copy image"))}>
        <ImageIcon />
        <T>Copy image</T>
      </MenuItem>
      <MenuItem onClick={() => run(save, msg("Could not save image"))}>
        <DownloadIcon />
        <T>Save image</T>
      </MenuItem>
    </>
  );
}

/**
 * The virtual list's item containers set `contain: paint`, which would cut off a row's toolbar
 * where it overlaps the row above. Lift it, and raise the container, only while a row is in use.
 */
export const TIMELINE_ROW_OVERFLOW = cn(
  "[&_[style*=contain]:has([data-relay-row]:hover)]:z-10 [&_[style*=contain]:has([data-relay-row]:hover)]:[contain:layout_style]!",
  "[&_[style*=contain]:has([data-relay-row]:focus-within)]:z-10 [&_[style*=contain]:has([data-relay-row]:focus-within)]:[contain:layout_style]!",
  "[&_[style*=contain]:has([data-popup-open])]:z-10 [&_[style*=contain]:has([data-popup-open])]:[contain:layout_style]!",
);
