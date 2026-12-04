import {
  LAN_GROUP_MESSAGE_MAX_LENGTH,
  type LanGroupId,
  type LanGroupMessageId,
} from "@t3tools/contracts";
import { ArrowUpIcon, AtSignIcon, BotIcon, UserRoundIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";

import { ComposerControl, ComposerControlIcon } from "../../components/chat/ComposerControl";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { sendLanGroupCommand } from "../client/hooks";
import { errorText } from "./feedback";
import {
  activeMentionQuery,
  carryPickedMentions,
  filterMentionCandidates,
  insertMention,
  mentionsToSend,
  type MentionCandidate,
  type PickedMention,
} from "./mentions";

interface Draft {
  readonly text: string;
  readonly picked: ReadonlyArray<PickedMention>;
}

const EMPTY_DRAFT: Draft = { text: "", picked: [] };

/**
 * The group's message box: Enter sends, Shift+Enter adds a line. Typing @ (or the @ button)
 * lists people and AIs to mention; a picked mention counts while its text stays as inserted.
 */
export function LanGroupComposer({
  groupId,
  candidates,
  replyTo,
  onCancelReply,
  onSent,
}: {
  readonly groupId: LanGroupId;
  /** Who can be mentioned from here: everyone but me. */
  readonly candidates: ReadonlyArray<MentionCandidate>;
  readonly replyTo: { readonly id: LanGroupMessageId; readonly label: string } | null;
  readonly onCancelReply: () => void;
  /** The message went out, answering `replyTo` as it was when sent. */
  readonly onSent: (repliedTo: LanGroupMessageId | null) => void;
}) {
  const gt = useGT();
  const listId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const text = draft.text;
  const query = activeMentionQuery(text, caret);
  const options =
    query === null || query.start === dismissedAt
      ? []
      : filterMentionCandidates(candidates, query.query);
  const picking = options.length > 0;
  const activeIndex = Math.min(active, options.length - 1);
  const replyId = replyTo?.id ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves keyboard focus to the message box when a reply is chosen
  useEffect(() => {
    if (replyId !== null) textareaRef.current?.focus();
  }, [replyId]);

  const replaceText = (
    next: { readonly text: string; readonly caret: number },
    added?: PickedMention,
  ) => {
    const picked = carryPickedMentions(draft.picked, text, next.text);
    flushSync(() => {
      setDraft({ text: next.text, picked: added ? [...picked, added] : picked });
      setCaret(next.caret);
      setActive(0);
    });
    textareaRef.current?.focus();
    textareaRef.current?.setSelectionRange(next.caret, next.caret);
  };

  const pick = (candidate: MentionCandidate) => {
    if (query === null) return;
    const inserted = insertMention(text, { start: query.start, end: caret }, candidate);
    replaceText(inserted, inserted.picked);
  };

  const startMention = () => {
    const at = textareaRef.current?.selectionStart ?? text.length;
    const before = text.slice(0, at);
    const prefix = before === "" || /\s$/.test(before) ? "@" : " @";
    setDismissedAt(null);
    replaceText({ text: `${before}${prefix}${text.slice(at)}`, caret: at + prefix.length });
  };

  const send = async () => {
    const trimmed = text.trim();
    if (trimmed === "" || sending) return;
    const repliedTo = replyId;
    setSending(true);
    setError(null);
    const failure = await sendLanGroupCommand(groupId, {
      type: "message.send",
      text: trimmed,
      mentions: mentionsToSend(draft.picked, text),
      replyTo: repliedTo,
    }).then(
      () => null,
      (cause: unknown) => errorText(cause),
    );
    setSending(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    // Keep anything typed while the message was on its way.
    setDraft((current) => (current.text.trim() === trimmed ? EMPTY_DRAFT : current));
    setCaret(0);
    onSent(repliedTo);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (picking) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((activeIndex + step + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const candidate = options[activeIndex];
        if (candidate) pick(candidate);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedAt(query?.start ?? null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <form
      className="relative flex flex-col gap-2 rounded-3xl border border-border bg-card px-4 pt-3 pb-2.5 shadow-composer dark:shadow-composer-dark"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {picking ? (
        <ul
          id={listId}
          role="listbox"
          aria-label={gt("People and AIs to mention")}
          className="absolute start-3 bottom-full mb-2 flex max-h-64 w-64 flex-col overflow-y-auto rounded-xl border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
        >
          {options.map((candidate, index) => (
            <li
              key={candidate.key}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5",
                index === activeIndex && "bg-accent",
              )}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => pick(candidate)}
            >
              {candidate.mention.type === "member" ? (
                <UserRoundIcon aria-hidden className="size-4 text-muted-foreground" />
              ) : (
                <BotIcon aria-hidden className="size-4 text-primary" />
              )}
              <span className="min-w-0 truncate">{candidate.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {replyTo !== null ? (
        <div className="flex items-center gap-2 border-s-2 border-input ps-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{replyTo.label}</span>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt("Cancel reply")}
            onClick={onCancelReply}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}
      <textarea
        ref={textareaRef}
        aria-label={gt("Group message")}
        placeholder={gt("Message the group. Type @ to mention someone or an AI.")}
        rows={2}
        maxLength={LAN_GROUP_MESSAGE_MAX_LENGTH}
        value={text}
        aria-autocomplete="list"
        aria-controls={picking ? listId : undefined}
        aria-activedescendant={picking ? `${listId}-${activeIndex}` : undefined}
        onChange={(event) => {
          const next = event.target.value;
          setDraft({ text: next, picked: carryPickedMentions(draft.picked, text, next) });
          setCaret(event.target.selectionStart);
          setActive(0);
          setError(null);
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        onBlur={() => setDismissedAt(query?.start ?? null)}
        onFocus={() => setDismissedAt(null)}
        className="max-h-60 min-h-12 w-full resize-none bg-transparent text-sm outline-none field-sizing-content placeholder:text-placeholder"
      />
      <div className="flex items-center gap-3">
        <ComposerControl aria-label={gt("Mention someone")} onClick={startMention}>
          <ComposerControlIcon icon={AtSignIcon} />
        </ComposerControl>
        {error !== null ? (
          <p role="alert" className="min-w-0 flex-1 text-xs text-destructive-foreground">
            {error}
          </p>
        ) : (
          <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            <T>Everyone in the group sees this</T>
          </p>
        )}
        <button
          type="submit"
          aria-label={gt("Send", { $context: "verb, sends the message" })}
          disabled={sending || text.trim() === ""}
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs hover:bg-message-action-hover focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64"
        >
          <ArrowUpIcon aria-hidden className="size-4" />
        </button>
      </div>
    </form>
  );
}
