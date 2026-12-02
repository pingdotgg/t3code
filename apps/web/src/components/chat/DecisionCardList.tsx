/**
 * Opt-in conversational decision cards (behind decisionCardsEnabled). A card
 * choice sends a normal user reply message; it never grants tool permissions,
 * which stay exclusively on the native approval mechanism.
 */
import { useRef, useState } from "react";
import { T, useGT } from "gt-react";
import {
  formatDecisionCardReply,
  type ResolvedDecisionCard,
} from "@t3tools/client-runtime/decision-cards";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

function CardShell({
  title,
  children,
}: {
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  return (
    <div className="mt-1.5 space-y-1.5 rounded-md border border-border bg-muted/30 px-3 py-2">
      <p className="text-sm font-medium">{title}</p>
      {children}
    </div>
  );
}

function OpenCardActions({
  resolved,
  canReply,
  onSendReply,
}: {
  readonly resolved: ResolvedDecisionCard;
  readonly canReply: boolean;
  readonly onSendReply: (text: string) => Promise<void>;
}) {
  const gt = useGT();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [freeform, setFreeform] = useState("");
  const { card } = resolved;

  // Rapid clicks dispatch before state re-renders, so the ref is the real guard.
  const sendingRef = useRef(false);
  const send = (text: string) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    void onSendReply(text)
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        sendingRef.current = false;
        setSending(false);
      });
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        {card.options.map((option) => (
          <Button
            key={option.id}
            type="button"
            size="sm"
            variant={option.tone === "destructive" ? "destructive" : "outline"}
            disabled={!canReply || sending}
            onClick={() => send(formatDecisionCardReply(card.id, option.replyText))}
          >
            {option.label}
          </Button>
        ))}
      </div>
      {card.allowFreeform ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = freeform.trim();
            if (trimmed === "") return;
            send(formatDecisionCardReply(card.id, trimmed));
          }}
        >
          <Input
            value={freeform}
            disabled={!canReply || sending}
            placeholder={gt("Reply with details")}
            onChange={(event) => setFreeform(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={!canReply || sending || freeform.trim() === ""}
          >
            <T>Send</T>
          </Button>
        </form>
      ) : null}
      {error !== null ? (
        <div className="flex items-center gap-1.5" role="alert">
          <p className="text-2xs text-destructive">{error}</p>
          <Button type="button" size="sm" variant="ghost" onClick={() => setError(null)}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function DecisionCardList({
  cards,
  canReply,
  onSendReply,
}: {
  readonly cards: ReadonlyArray<ResolvedDecisionCard>;
  readonly canReply: boolean;
  readonly onSendReply: ((text: string) => Promise<void>) | undefined;
}) {
  const gt = useGT();
  if (cards.length === 0) return null;
  return (
    <div className="space-y-1.5" data-decision-cards="true">
      {cards.map((resolved) => {
        const { card, resolution } = resolved;
        return (
          <CardShell key={card.id} title={card.title}>
            {card.body !== null && card.body.trim() !== "" ? (
              <p className="text-xs text-muted-foreground">{card.body}</p>
            ) : null}
            {resolved.matchedPullRequest !== null ? (
              <p className="text-2xs text-muted-foreground">
                <a
                  className="text-primary underline"
                  href={resolved.matchedPullRequest.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {gt("PR #{number}", { number: resolved.matchedPullRequest.number })}
                </a>
              </p>
            ) : null}
            {resolution.status === "open" ? (
              onSendReply !== undefined ? (
                <OpenCardActions
                  resolved={resolved}
                  canReply={canReply}
                  onSendReply={onSendReply}
                />
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  {card.options.map((option) => (
                    <Button key={option.id} type="button" size="sm" variant="outline" disabled>
                      {option.label}
                    </Button>
                  ))}
                </div>
              )
            ) : null}
            {resolution.status === "answered" || resolution.status === "rejected" ? (
              <p className="text-xs text-muted-foreground">
                {resolution.status === "answered" ? <T>Answered:</T> : <T>Declined:</T>}{" "}
                <span className="text-foreground">{resolution.replyText}</span>
              </p>
            ) : null}
            {resolution.status === "closed" ? (
              <p className="text-xs text-muted-foreground">
                <T>Closed</T>
                {resolution.reason !== null ? `, ${resolution.reason}` : ""}
              </p>
            ) : null}
            {resolution.status === "superseded" ? (
              <p className="text-xs text-muted-foreground">
                <T>Replaced by a newer prompt</T>
              </p>
            ) : null}
            {resolution.status === "unknown-truncated" ? (
              <p className="text-xs text-muted-foreground">
                <T>Earlier in history. Load newer messages to confirm status</T>
              </p>
            ) : null}
            <p className={cn("text-2xs text-muted-foreground/80")}>
              <T>Conversation reply, does not grant tool permissions</T>
            </p>
          </CardShell>
        );
      })}
    </div>
  );
}
