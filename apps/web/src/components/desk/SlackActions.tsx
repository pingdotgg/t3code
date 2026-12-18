// oxlint-disable t3code/no-untranslated-copy -- the personal Desk fork uses English
import { useState } from "react";
import { CheckIcon, MessageSquareTextIcon, ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import type { DeskCard } from "./paint.logic";
import { isArchived, type SlackAction, type SlackFeedback } from "./slackFeedback";

export const askKey = (card: DeskCard) => card.id + "/" + card.messageTs;

export function useSlackFeedback() {
  const [updates, setUpdates] = useState<Record<string, SlackFeedback>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<{ key: string; version: number } | null>(null);
  function project(card: DeskCard) {
    const value = updates[askKey(card)];
    return value && value.version > (card.feedback?.version ?? 0)
      ? { ...card, feedback: value }
      : card;
  }
  async function change(card: DeskCard, action: SlackAction, note?: string) {
    if (pending || !card.messageTs) return;
    const key = askKey(card);
    const form = new FormData();
    form.set("id", card.id);
    form.set("messageTs", card.messageTs);
    form.set("action", action);
    form.set("version", String(card.feedback?.version ?? 0));
    if (note !== undefined) form.set("note", note);
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/desk-api/slack/feedback", {
        method: "POST",
        headers: { "x-desk-thread": "1" },
        body: form,
      });
      if (!response.ok) throw new Error();
      const feedback = (await response.json()) as SlackFeedback;
      setUpdates((old) => ({ ...old, [key]: feedback }));
      setUndo(action === "done" || action === "reject" ? { key, version: feedback.version } : null);
      return feedback;
    } catch {
      setError("Couldn’t save this change. Refresh Desk and try again.");
    } finally {
      setPending(false);
    }
  }
  return { project, change, pending, error, undo };
}

export function SlackActions({
  card,
  pending,
  change,
  expanded = false,
}: {
  card: DeskCard;
  pending: boolean;
  change: (action: SlackAction, note?: string) => Promise<SlackFeedback | undefined>;
  expanded?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const feedback = card.feedback;
  const rating = feedback?.rating;
  const archived = isArchived(feedback);
  if (!card.messageTs) return null;
  return (
    <div className="shrink-0">
      <div className="flex flex-wrap items-center gap-1">
        {(!archived || rating) &&
          (
            [
              ["valuable", "Valuable", ThumbsUpIcon],
              ["irrelevant", "Not relevant", ThumbsDownIcon],
            ] as const
          ).map(([value, label, Icon]) => {
            const pressed = rating === value;
            if (archived && !pressed) return null;
            return (
              <SharedTooltipTrigger
                key={value}
                label={pressed ? "Clear rating" : label}
                render={
                  <Button
                    size={expanded ? "xs" : "icon-xs"}
                    variant={pressed ? "secondary" : "ghost-muted"}
                    aria-label={label}
                    aria-pressed={pressed}
                    disabled={pending}
                    onClick={() =>
                      void change(pressed ? "clear" : value === "valuable" ? "valuable" : "reject")
                    }
                  >
                    <Icon fill={pressed ? "currentColor" : "none"} />
                    {expanded && label}
                  </Button>
                }
              />
            );
          })}
        {rating && (
          <SharedTooltipTrigger
            label={feedback?.note ? "Edit feedback note" : "Add feedback note"}
            render={
              <Button
                size="icon-xs"
                variant={editing || feedback?.note ? "secondary" : "ghost-muted"}
                aria-label="Feedback note"
                aria-expanded={editing}
                disabled={pending}
                onClick={() => setEditing(!editing)}
              >
                <MessageSquareTextIcon />
              </Button>
            }
          />
        )}
        <div className="ml-auto">
          {archived ? (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void change("restore")}
            >
              Restore
            </Button>
          ) : (
            <SharedTooltipTrigger
              label="No more action needed"
              render={
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={pending}
                  onClick={() => void change("done")}
                >
                  <CheckIcon />
                  Done
                </Button>
              }
            />
          )}
        </div>
      </div>
      {editing && rating && (
        <form
          className="grid gap-1.5 pt-2"
          onSubmit={(event) => {
            event.preventDefault();
            const note = new FormData(event.currentTarget).get("note");
            if (typeof note === "string")
              void change("note", note).then((saved) => {
                if (saved) setEditing(false);
              });
          }}
        >
          <Textarea
            name="note"
            aria-label="Private feedback note"
            placeholder="Why this rating? (Desk only)"
            maxLength={240}
            rows={2}
            defaultValue={feedback?.note}
          />
          <div className="flex justify-end gap-1">
            <Button type="button" size="xs" variant="ghost-muted" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button type="submit" size="xs" disabled={pending}>
              Save note
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
