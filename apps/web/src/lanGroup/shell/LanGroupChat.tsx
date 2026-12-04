import type {
  LanGroupActor,
  LanGroupId,
  LanGroupMessage,
  LanGroupMessageId,
  LanGroupSnapshot,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { BotIcon, ReplyIcon, UserRoundIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "../../components/ui/button";
import { useClientSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { observeIntersection } from "../../lib/observeIntersection";
import { cn } from "../../lib/utils";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { LanGroupMessageCardView } from "../ai/LanGroupMessageCardView";
import { sendLanGroupCommand } from "../client/hooks";
import { mentionsMember, type LanGroupViewState } from "../client/reduce";
import { readSeqToMark } from "./chatRead";
import { LanGroupComposer } from "./LanGroupComposer";
import { holdViewedChat } from "./mentionAlerts";
import { mentionCandidates, mentionKey, messageSegments, type MentionCandidate } from "./mentions";
import { actorName } from "./names";

const NEAR_BOTTOM_PX = 80;
const QUOTE_LENGTH = 80;

function subscribeAttention(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  window.addEventListener("focus", listener);
  window.addEventListener("blur", listener);
  return () => {
    document.removeEventListener("visibilitychange", listener);
    window.removeEventListener("focus", listener);
    window.removeEventListener("blur", listener);
  };
}

const readAttention = () => document.visibilityState === "visible" && document.hasFocus();

const isMine = (message: LanGroupMessage, snapshot: LanGroupSnapshot) =>
  message.author.type === "member" && message.author.memberId === snapshot.me;

function ActorGlyph({ actor }: { readonly actor: LanGroupActor }) {
  return actor.type === "group-ai" || actor.type === "member-ai" ? (
    <BotIcon aria-hidden className="size-3.5 text-primary" />
  ) : (
    <UserRoundIcon aria-hidden className="size-3.5" />
  );
}

function MessageText({
  message,
  me,
  candidates,
}: {
  readonly message: LanGroupMessage;
  readonly me: LanGroupSnapshot["me"];
  readonly candidates: ReadonlyArray<MentionCandidate>;
}) {
  const myKey = mentionKey({ type: "member", memberId: me });
  return messageSegments(message.text, message.mentions, candidates).map((segment) =>
    segment.type === "text" ? (
      <span key={segment.start}>{segment.text}</span>
    ) : (
      <span
        key={segment.start}
        className={cn(
          "rounded-sm px-0.5 font-medium text-primary",
          segment.keys.includes(myKey) && "bg-primary/10",
        )}
      >
        {segment.text}
      </span>
    ),
  );
}

function ChatMessage({
  groupId,
  message,
  snapshot,
  view,
  candidates,
  parent,
  time,
  highlighted,
  onReply,
  onOpenTask,
}: {
  readonly groupId: LanGroupId;
  readonly message: LanGroupMessage;
  readonly snapshot: LanGroupSnapshot;
  readonly view: LanGroupViewState;
  readonly candidates: ReadonlyArray<MentionCandidate>;
  readonly parent: LanGroupMessage | null;
  readonly time: string;
  readonly highlighted: boolean;
  readonly onReply: () => void;
  readonly onOpenTask: (taskId: LanGroupTaskId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const mine = isMine(message, snapshot);
  const mentionsMe = !mine && mentionsMember(message, snapshot.me);
  const card =
    message.card === null ? null : (
      <LanGroupMessageCardView
        groupId={groupId}
        card={message.card}
        view={view}
        onOpenTask={onOpenTask}
      />
    );
  // Join and leave lines and other notes from T3 Code sit in the middle, without a name.
  if (message.author.type === "system") {
    return (
      <div className="flex flex-col items-center gap-2">
        {message.text !== "" ? (
          <p className="max-w-[80%] text-center text-xs whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
            {message.text}
          </p>
        ) : null}
        {card}
      </div>
    );
  }
  const name = actorName(snapshot.members, message.author, m);
  const quote =
    message.replyTo === null
      ? null
      : parent === null
        ? gt("Reply to an earlier message")
        : gt("Reply to {name}: {text}", {
            name: actorName(snapshot.members, parent.author, m),
            text:
              parent.text.length > QUOTE_LENGTH
                ? `${parent.text.slice(0, QUOTE_LENGTH)}…`
                : parent.text,
          });
  return (
    <article
      data-message-id={message.id}
      data-highlighted={highlighted || undefined}
      className={cn(
        "group/message flex flex-col gap-1 rounded-xl",
        mine ? "items-end" : "items-start",
        highlighted && "-mx-2 bg-accent/60 px-2 py-1.5",
      )}
      aria-label={mentionsMe ? gt("{name} mentioned you", { name }) : undefined}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {mine ? null : <ActorGlyph actor={message.author} />}
        <span className="font-medium text-foreground">{name}</span>
        <time dateTime={message.createdAt}>{time}</time>
        <span className="opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={gt("Reply to {name}", { name })}
            onClick={onReply}
          >
            <ReplyIcon />
            <T context="button, replies to a chat message">Reply</T>
          </Button>
        </span>
      </div>
      {message.text !== "" ? (
        <div
          className={cn(
            "flex max-w-[80%] min-w-0 flex-col rounded-2xl bg-message px-3.5 py-2 text-sm leading-relaxed text-message-foreground whitespace-pre-wrap [overflow-wrap:anywhere]",
            mentionsMe && "rounded-s-md border-s-3 border-warning bg-warning-surface",
          )}
        >
          {quote !== null ? (
            <span className="mb-1 line-clamp-2 border-s-2 border-input ps-2 text-xs text-muted-foreground">
              {quote}
            </span>
          ) : null}
          <span>
            <MessageText message={message} me={snapshot.me} candidates={candidates} />
          </span>
        </div>
      ) : null}
      {card !== null ? <div className="w-full max-w-xl">{card}</div> : null}
    </article>
  );
}

/** The group's messages, newest at the bottom, and the composer under them. */
export function LanGroupChat({
  groupId,
  view,
  snapshot,
  focus,
  onOpenTask,
}: {
  readonly groupId: LanGroupId;
  readonly view: LanGroupViewState;
  readonly snapshot: LanGroupSnapshot;
  /** A message to bring into view and mark, e.g. from a clicked notification. */
  readonly focus: { readonly messageId: LanGroupMessageId; readonly token: number } | null;
  readonly onOpenTask: (taskId: LanGroupTaskId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const attentive = useSyncExternalStore(subscribeAttention, readAttention, () => false);
  // Where the unread divider sits: what was read when the chat opened.
  const [dividerSeq] = useState(snapshot.readSeq);
  const [replyTo, setReplyTo] = useState<LanGroupMessage | null>(null);
  // Whether the newest message is on screen; the observer reports it as soon as it starts.
  const [atBottom, setAtBottom] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const markedSeqRef = useRef(snapshot.readSeq);
  const focusedTokenRef = useRef<number | null>(null);
  const connected = view.connection === "connected";

  const messages = snapshot.messages;
  const candidates = mentionCandidates(snapshot.members, m);
  const byId = new Map(messages.map((message) => [message.id, message]));
  const firstUnread = messages.find(
    (message) => message.seq > dividerSeq && !isMine(message, snapshot),
  );
  const latestSeq = messages.at(-1)?.seq ?? 0;
  const latestId = messages.at(-1)?.id ?? null;
  const lastIsMine = messages.at(-1) !== undefined && isMine(messages.at(-1)!, snapshot);
  const nowMs = Date.parse(`${nowMinute}Z`);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the @ alerts which chat is on screen while this one is mounted
  useEffect(() => holdViewedChat(groupId), [groupId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- watches whether the end of the scrolling list is on screen
  useEffect(() => {
    const scroller = scrollRef.current;
    const bottom = bottomRef.current;
    if (scroller === null || bottom === null) return;
    return observeIntersection(bottom, (entry) => setAtBottom(entry.isIntersecting), {
      root: scroller,
      rootMargin: `0px 0px ${NEAR_BOTTOM_PX}px 0px`,
    });
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves my read position on the group host to what is on screen, again after a failed mark once reconnected
  useEffect(() => {
    const seq = readSeqToMark({
      attentive,
      atBottom,
      connected,
      latestSeq,
      readSeq: snapshot.readSeq,
      markedSeq: markedSeqRef.current,
    });
    if (seq === null) return;
    markedSeqRef.current = seq;
    const readSeq = snapshot.readSeq;
    void sendLanGroupCommand(groupId, { type: "read.mark", seq }).catch(() => {
      markedSeqRef.current = readSeq;
    });
  }, [attentive, atBottom, connected, groupId, latestSeq, snapshot.readSeq]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the newest message in view as a chat does, unless the person scrolled up
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null || latestId === null) return;
    if (atBottom || lastIsMine) scroller.scrollTop = scroller.scrollHeight;
  }, [atBottom, latestId, lastIsMine]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the chat at the first unread message, else at the newest, once its rows are laid out
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    const divider = scroller.querySelector("[data-unread-divider]");
    scroller.scrollTop =
      divider instanceof HTMLElement
        ? Math.max(0, divider.offsetTop - scroller.clientHeight / 3)
        : scroller.scrollHeight;
  }, []);

  const focusToken = focus?.token ?? null;
  const focusId = focus?.messageId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls a message asked for by a notification into view once its row exists
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null || latestId === null || focusToken === null) return;
    if (focusedTokenRef.current === focusToken) return;
    const row = scroller.querySelector(`[data-message-id="${CSS.escape(focusId ?? "")}"]`);
    if (!(row instanceof HTMLElement)) return;
    focusedTokenRef.current = focusToken;
    row.scrollIntoView({ block: "center" });
  }, [focusToken, focusId, latestId]);

  return (
    <section
      aria-label={gt("Chat", { $context: "LAN group messages" })}
      className="flex min-w-0 flex-1 flex-col"
    >
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        {messages.length === 0 ? (
          <p className="chat-content-lane px-4 py-10 text-center text-sm text-muted-foreground">
            <T>No messages yet. Say hello, or @ the group AI to split some work into tasks.</T>
          </p>
        ) : (
          <ol className="chat-content-lane flex flex-col gap-4 px-4 pt-4 pb-3">
            {messages.map((message) => (
              <li key={message.id} className="flex flex-col gap-4">
                {message === firstUnread ? (
                  <div
                    data-unread-divider
                    role="separator"
                    className="flex items-center gap-3 text-xs font-medium text-primary"
                  >
                    <span aria-hidden className="h-px flex-1 bg-primary/40" />
                    <T>New messages</T>
                    <span aria-hidden className="h-px flex-1 bg-primary/40" />
                  </div>
                ) : null}
                <ChatMessage
                  groupId={groupId}
                  message={message}
                  snapshot={snapshot}
                  view={view}
                  candidates={candidates}
                  parent={message.replyTo === null ? null : (byId.get(message.replyTo) ?? null)}
                  time={formatDayAwareTimestamp(
                    message.createdAt,
                    timestampFormat,
                    nowMs,
                    undefined,
                    m,
                  )}
                  highlighted={message.id === focusId}
                  onReply={() => setReplyTo(message)}
                  onOpenTask={onOpenTask}
                />
              </li>
            ))}
          </ol>
        )}
        <div ref={bottomRef} aria-hidden className="h-px" />
      </div>
      <div className="chat-content-lane shrink-0 px-4 pb-4">
        <LanGroupComposer
          groupId={groupId}
          candidates={candidates.filter(
            (candidate) => candidate.key !== mentionKey({ type: "member", memberId: snapshot.me }),
          )}
          replyTo={
            replyTo === null
              ? null
              : {
                  id: replyTo.id,
                  label: gt("Replying to {name}", {
                    name: actorName(snapshot.members, replyTo.author, m),
                  }),
                }
          }
          onCancelReply={() => setReplyTo(null)}
          onSent={(repliedTo) =>
            setReplyTo((current) => (current?.id === repliedTo ? null : current))
          }
        />
      </div>
    </section>
  );
}
