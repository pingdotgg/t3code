// oxlint-disable t3code/no-untranslated-copy -- the personal Desk fork uses English
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { SlackComposer, type SlackDraft } from "./SlackComposer";
import { PaperclipIcon, SmilePlusIcon } from "lucide-react";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Button } from "../ui/button";

import type { DeskCard } from "./paint.logic";
import type { SlackTranscript, SlackEntry, SlackReaction } from "./slackTranscript";

const emoji: Record<string, string> = {
  eyes: "👀",
  "+1": "👍",
  thumbsup: "👍",
  heart: "❤️",
  white_check_mark: "✅",
  heavy_check_mark: "✔️",
  pray: "🙏",
  tada: "🎉",
  raised_hands: "🙌",
  fire: "🔥",
  rocket: "🚀",
  thinking_face: "🤔",
  clap: "👏",
  joy: "😂",
  wave: "👋",
  ok_hand: "👌",
};
const pickerEmoji = Object.entries(emoji).filter(([name]) => name !== "thumbsup");

type ReactionProps = {
  cardId: string;
  onReactions: (ts: string, reactions: SlackReaction[]) => void;
};
function Reactions({ cardId, message, onReactions }: ReactionProps & { message: SlackEntry }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  async function toggle(name: string, add: boolean) {
    if (pending) return;
    setOpen(false);
    setPending(true);
    setFailed(false);
    const body = new FormData();
    body.set("id", cardId);
    body.set("ts", message.ts);
    body.set("action", add ? "add" : "remove");
    body.set("name", name);
    try {
      const response = await fetch("/desk-api/slack/reaction", {
        method: "POST",
        headers: { "x-desk-thread": "1" },
        body,
      });
      if (!response.ok) throw new Error("Reaction failed");
      const reactions = (await response.json()) as SlackReaction[];
      if (!Array.isArray(reactions)) throw new Error("Invalid reaction result");
      onReactions(message.ts, reactions);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <div className="absolute top-0 right-0 rounded-md bg-popover pointer-fine:opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 has-aria-expanded:opacity-100">
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (next) setFailed(false);
          }}
        >
          <PopoverTrigger
            render={
              <Button
                disabled={pending}
                size="icon-xs"
                variant="ghost-muted"
                aria-label="Add reaction"
              />
            }
          >
            <SmilePlusIcon />
          </PopoverTrigger>
          <PopoverPopup align="end" side="bottom" padding="compact" aria-label="Choose a reaction">
            <div className="grid grid-cols-5 gap-1">
              {open &&
                pickerEmoji.map(([name, symbol]) => {
                  const mine = message.reactions.some((r) => r.name === name && r.mine);
                  return (
                    <Button
                      key={name}
                      variant={mine ? "secondary" : "ghost"}
                      size="icon"
                      aria-label={name}
                      aria-pressed={mine}
                      onClick={(event) => {
                        if (event.isTrusted) void toggle(name, !mine);
                      }}
                    >
                      {symbol}
                    </Button>
                  );
                })}
            </div>
          </PopoverPopup>
        </Popover>
      </div>
      {message.reactions.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1" aria-busy={pending}>
          {message.reactions.map(({ name, count, mine }) => (
            <Button
              key={name}
              size="xs-pill"
              variant={mine ? "default" : "outline"}
              disabled={pending}
              aria-label={name + " " + count}
              aria-pressed={!!mine}
              onClick={(event) => {
                if (event.isTrusted) void toggle(name, !mine);
              }}
            >
              {emoji[name] ?? ":" + name + ":"} {count}
            </Button>
          ))}
        </div>
      )}
      {failed && (
        <div role="alert" className="mt-1 text-xs text-destructive">
          Couldn’t update your reaction. Try again.
        </div>
      )}
    </>
  );
}

const decode = (s: string) =>
  s.replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&");
function slackText(text: string, users: SlackTranscript["users"]) {
  const tokens = text.split(
    /(```[\s\S]*?```|`[^`\n]+`|<[^<>\n]+>|\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~|:[\w+-]+:)/g,
  );
  let offset = 0;
  return tokens.map((token, i) => {
    const key = offset;
    offset += token.length;
    if (i % 2 === 0) return decode(token);
    const inner = decode(token.slice(1, -1));
    if (token.startsWith("```"))
      return (
        <pre key={key} className="my-1 overflow-x-auto rounded-md bg-muted p-2 text-xs">
          {decode(token.slice(3, -3))}
        </pre>
      );
    switch (token[0]) {
      case "`":
        return (
          <code key={key} className="rounded border bg-muted px-1 text-xs">
            {inner}
          </code>
        );
      case "*":
        return <strong key={key}>{inner}</strong>;
      case "_":
        return <em key={key}>{inner}</em>;
      case "~":
        return <s key={key}>{inner}</s>;
      case ":":
        return emoji[inner] ?? token;
      case "<": {
        const [target = "", label] = inner.split("|");
        if (/^https?:\/\//i.test(target))
          return (
            <a
              key={key}
              className="text-primary hover:underline"
              href={target}
              target="_blank"
              rel="noopener noreferrer"
            >
              {label || target}
            </a>
          );
        if (target.startsWith("@"))
          return (
            <span key={key} className="rounded bg-primary/10 px-0.5 text-primary">
              @{users[target.slice(1)]?.name || label || target.slice(1)}
            </span>
          );
        if (target.startsWith("#")) return "#" + (label || target.slice(1));
        return label || target;
      }
      default:
        return token;
    }
  });
}

function messageBody(text: string, users: SlackTranscript["users"]) {
  const prefix = /^(?:>|&gt;) ?/;
  if (!/^(?:>|&gt;)/m.test(text)) return slackText(text, users);
  const runs: { start: number; quote: boolean; lines: string[] }[] = [];
  let fenced = false;
  let multiline = false;
  for (const [index, line] of text.split("\n").entries()) {
    const block = !fenced && /^(?:>|&gt;){3} ?/.test(line);
    if (block) multiline = true;
    const quote = multiline || (!fenced && prefix.test(line));
    const content = block
      ? line.replace(/^(?:>|&gt;){3} ?/, "")
      : quote
        ? line.replace(prefix, "")
        : line;
    if ((content.match(/```/g)?.length ?? 0) % 2) fenced = !fenced;
    const last = runs.at(-1);
    if (last?.quote === quote) last.lines.push(content);
    else runs.push({ start: index, quote, lines: [content] });
  }
  return runs.map((run) => {
    const body = slackText(run.lines.join("\n"), users);
    return run.quote ? (
      <blockquote key={run.start} className="my-1 border-l-4 border-muted-foreground/60 pl-3">
        {body}
      </blockquote>
    ) : (
      <div key={run.start}>{body}</div>
    );
  });
}

const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
function Message({
  cardId,
  onReactions,
  message,
  previous,
  users,
}: {
  message: SlackEntry;
  previous: SlackEntry | undefined;
  users: SlackTranscript["users"];
} & ReactionProps) {
  const date = new Date(Number(message.ts) * 1000);
  const person = users[message.user];
  const name = person?.name || message.user;
  const newDay = previous && day.format(date) !== day.format(Number(previous.ts) * 1000);
  const grouped =
    !newDay && previous?.user === message.user && Number(message.ts) - Number(previous.ts) < 300;
  return (
    <>
      {newDay && (
        <div className="my-4 flex items-center gap-3 text-2xs text-muted-foreground">
          <div className="h-px flex-1 bg-border" />
          {day.format(date)}
          <div className="h-px flex-1 bg-border" />
        </div>
      )}
      <article
        aria-label={date.toLocaleString()}
        className={
          grouped
            ? "group/message relative mt-0.5 pl-10 pr-8"
            : "group/message relative mt-3 flex gap-2 pr-8 first:mt-0"
        }
      >
        {!grouped &&
          (person?.avatar ? (
            <img
              alt=""
              src={person.avatar}
              referrerPolicy="no-referrer"
              className="size-8 shrink-0 rounded-md"
            />
          ) : (
            <div
              aria-hidden
              className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-semibold text-primary-foreground"
            >
              {name.slice(0, 1).toUpperCase()}
            </div>
          ))}
        <div className="min-w-0 flex-1">
          {!grouped && (
            <div className="flex items-baseline gap-1.5">
              <strong className="truncate text-compact">{name}</strong>
              <time
                className="shrink-0 text-2xs text-muted-foreground"
                dateTime={date.toISOString()}
              >
                {time.format(date)}
              </time>
            </div>
          )}
          <div className="whitespace-pre-wrap mt-0.5 text-compact wrap-anywhere">
            {messageBody(message.text, users)}
          </div>
          {message.files?.length ? (
            <div className="mt-1 flex w-fit max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
              <PaperclipIcon className="size-3.5 shrink-0" />
              <span className="truncate">{message.files.join(", ")}</span>
            </div>
          ) : null}
          <Reactions cardId={cardId} message={message} onReactions={onReactions} />
        </div>
      </article>
    </>
  );
}

async function readThread(id: string, mode: "cached" | "latest" | "older", signal: AbortSignal) {
  const response = await fetch("/desk-api/slack/thread?" + new URLSearchParams({ id, mode }), {
    signal,
    headers: { "x-desk-thread": "1" },
  });
  if (!response.ok) throw new Error("Slack thread unavailable");
  return (await response.json()) as SlackTranscript | null;
}

type DraftProps = {
  actions: ReactNode;
  draft: SlackDraft | undefined;
  save: (value: SlackDraft) => void;
};
function Transcript({
  card,
  close,
  actions,
  draft,
  save,
}: { card: DeskCard; close: () => void } & DraftProps) {
  const [data, setData] = useState<SlackTranscript | null>(null);
  function onReactions(ts: string, reactions: SlackReaction[]) {
    setData(
      (current) =>
        current && {
          ...current,
          messages: current.messages.map((m) => (m.ts === ts ? { ...m, reactions } : m)),
        },
    );
  }
  const [error, setError] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const load = useRef<(mode: "latest" | "older") => void>(() => {});
  const anchor = useRef<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the local copy first and refresh only the open Slack thread
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let busy = false;
    let pendingRefresh = false;
    const run = async (mode: "latest" | "older", initial = false) => {
      if (busy || signal.aborted) return;
      busy = true;
      if (mode === "older") setLoadingOlder(true);
      try {
        if (initial) {
          const cached = await readThread(card.id, "cached", signal);
          if (cached && !signal.aborted) {
            anchor.current = 0;
            setData(cached);
          }
        }
        const next = await readThread(card.id, mode, signal);
        if (signal.aborted) return;
        if (!next?.messages.length) throw new Error("Empty thread");
        const el = list.current;
        if (el)
          anchor.current =
            mode === "older"
              ? el.scrollHeight - el.scrollTop
              : el.scrollHeight - el.clientHeight - el.scrollTop < 20
                ? 0
                : null;
        setData(next);
        setError(false);
      } catch {
        if (!signal.aborted) setError(true);
      } finally {
        busy = false;
        if (pendingRefresh && !signal.aborted) {
          pendingRefresh = false;
          void run("latest");
        }
        if (!signal.aborted) setLoadingOlder(false);
      }
    };
    load.current = (mode) => {
      if (busy && mode === "latest") pendingRefresh = true;
      else void run(mode);
    };
    void run("latest", true);
    const timer = setInterval(() => {
      if (!document.hidden) void run("latest");
    }, 15000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [card.id]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserve the visible reply when earlier pages are prepended
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || !data) return;
    if (anchor.current !== null) el.scrollTop = el.scrollHeight - anchor.current;
    anchor.current = null;
  }, [data]);
  return (
    <>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <SheetTitle className="min-w-0 flex-1">
          <span className="block truncate text-compact">
            {data ? "#" + data.channelName : "Slack thread"}
          </span>
        </SheetTitle>
        <Button variant="outline" size="xs" onClick={close}>
          Close
        </Button>
      </div>
      {actions}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b px-4 py-2 text-sm"
        >
          {data
            ? "Couldn’t update Slack. Showing saved messages."
            : "Couldn’t load this Slack thread."}
          <Button size="compact" variant="outline" onClick={() => load.current("latest")}>
            Retry
          </Button>
        </div>
      )}
      <div
        ref={list}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 [overflow-anchor:none]"
        onScroll={(e) => {
          if (data?.hasOlder && e.currentTarget.scrollTop <= 0) load.current("older");
        }}
      >
        {data?.hasOlder && (
          <div className="mb-3 text-center">
            <Button
              size="compact"
              variant="ghost-muted"
              disabled={loadingOlder}
              onClick={() => load.current("older")}
            >
              {loadingOlder ? "Loading…" : "Load earlier replies"}
            </Button>
          </div>
        )}
        {data
          ? data.messages.map((message, index) => (
              <Message
                key={message.ts}
                cardId={card.id}
                onReactions={onReactions}
                message={message}
                previous={data.messages[index - 1]}
                users={data.users}
              />
            ))
          : !error && (
              <div role="status" className="text-sm text-muted-foreground">
                Loading Slack thread…
              </div>
            )}
      </div>
      <SlackComposer
        cardId={card.id}
        ready={!!data}
        onSent={() => load.current("latest")}
        channel={data?.channelName ?? card.channel ?? "Slack"}
        users={data?.users ?? {}}
        initial={draft}
        suggestion={card.suggested}
        save={save}
      />
    </>
  );
}

export function SlackThread({
  card,
  onClose,
  actions,
  draft,
  save,
}: { card: DeskCard; onClose: () => void } & DraftProps) {
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetPopup
        side="right"
        variant="overlay"
        showCloseButton={false}
        className="w-[86vw] max-w-[760px] max-sm:w-full"
      >
        <Transcript
          actions={actions}
          draft={draft}
          save={save}
          key={card.id}
          card={card}
          close={onClose}
        />
      </SheetPopup>
    </Sheet>
  );
}
