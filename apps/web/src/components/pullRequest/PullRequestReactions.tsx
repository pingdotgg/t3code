import { useAtomCommand } from "~/state/use-atom-command";
import type {
  EnvironmentId,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestRef,
} from "@t3tools/contracts";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import { SmilePlusIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { pullRequestEnvironment } from "~/state/pullRequests";

import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  applyPendingPullRequestReactions,
  type PendingPullRequestReaction,
  PULL_REQUEST_REACTION_ORDER,
  pullRequestReactionEmoji,
  pullRequestReactionName,
  pullRequestReactionTooltip,
  pullRequestReactionsSignature,
  retainPendingPullRequestReactions,
} from "@t3tools/client-runtime/pull-request-reactions";

const PILL_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

const EMPTY_PENDING: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction> =
  new Map();

/** Reaction pills with a picker. `onReact` resolves to whether the host saved the change. */
export function ReactionBar({
  reactions,
  canReact,
  onReact,
  className,
}: {
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  readonly canReact: boolean;
  readonly onReact: (content: PullRequestReactionContent, reacted: boolean) => Promise<boolean>;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pending, setPending] = useState<{
    readonly signature: string;
    readonly reactions: ReadonlyArray<PullRequestReaction> | null;
    readonly values: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction>;
  }>({ signature: "", reactions: null, values: EMPTY_PENDING });

  const signature = pullRequestReactionsSignature(reactions);
  let values = pending.values;
  if (values.size > 0 && (pending.signature !== signature || pending.reactions !== reactions)) {
    values = retainPendingPullRequestReactions(reactions, values);
    setPending({ signature, reactions, values });
  }
  const shown = applyPendingPullRequestReactions(reactions, values);

  const toggle = async (content: PullRequestReactionContent, reacted: boolean) => {
    const entry: PendingPullRequestReaction = { reacted };
    setPending((current) => {
      const base =
        current.values.size > 0 &&
        (current.signature !== signature || current.reactions !== reactions)
          ? retainPendingPullRequestReactions(reactions, current.values)
          : current.values;
      const next = new Map(base);
      next.set(content, entry);
      return { signature, reactions, values: next };
    });
    const saved = await onReact(content, reacted);
    setPending((current) => {
      if (current.values.get(content) !== entry) return current;
      const next = new Map(current.values);
      if (saved) next.set(content, { ...entry, saved });
      else next.delete(content);
      return { signature: current.signature, reactions: current.reactions, values: next };
    });
    if (saved) return;
    toastManager.add({ type: "error", title: messages(msg("The reaction could not be saved")) });
  };

  if (shown.length === 0 && !canReact) return null;

  return (
    <div className={cn("flex min-w-0 max-w-full flex-wrap items-center gap-1", className)}>
      {shown.map((reaction) => (
        <SharedTooltipTrigger
          key={reaction.content}
          render={
            <button
              type="button"
              aria-pressed={reaction.viewerHasReacted}
              aria-label={gt({
                context: "reaction button: reaction name and how many people used it",
              })`${{ reaction: pullRequestReactionName(reaction.content, messages) }}, ${{ count: reaction.count }}`}
              disabled={!canReact}
              className={cn(
                PILL_CLASS,
                reaction.viewerHasReacted
                  ? "border-primary/60 bg-primary/10 text-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                  : "border-border/70 bg-muted/40 text-muted-foreground",
                canReact ? "hover:border-primary/60" : "cursor-default",
              )}
              onClick={() => void toggle(reaction.content, !reaction.viewerHasReacted)}
            />
          }
          label={pullRequestReactionTooltip(reaction, messages, locale)}
        >
          <span aria-hidden>{pullRequestReactionEmoji(reaction.content)}</span>
          <span className="tabular-nums">{reaction.count}</span>
        </SharedTooltipTrigger>
      ))}

      {canReact ? (
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={gt`Add a reaction`}
                className={cn(
                  PILL_CLASS,
                  "border-border/70 px-1.5 text-muted-foreground hover:border-primary/60 hover:text-foreground",
                )}
              />
            }
          >
            <SmilePlusIcon aria-hidden className="size-3.5" />
          </PopoverTrigger>
          <PopoverPopup align="start" side="top" padding="compact">
            <div className="flex items-center gap-0.5">
              {PULL_REQUEST_REACTION_ORDER.map((content) => {
                const reacted =
                  shown.find((reaction) => reaction.content === content)?.viewerHasReacted ?? false;
                return (
                  <button
                    key={content}
                    type="button"
                    aria-pressed={reacted}
                    aria-label={pullRequestReactionName(content, messages)}
                    className={cn(
                      "flex size-7 items-center justify-center rounded-md text-base outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      reacted &&
                        "bg-primary/10 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                    )}
                    onClick={() => {
                      setPickerOpen(false);
                      void toggle(content, !reacted);
                    }}
                  >
                    <span aria-hidden>{pullRequestReactionEmoji(content)}</span>
                  </button>
                );
              })}
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
    </div>
  );
}

export function PullRequestReactionBar({
  reactions,
  canReact,
  subjectId,
  environmentId,
  reference,
  onRefresh,
  className,
}: {
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  readonly canReact: boolean;
  /** Omit to react to the pull request description. */
  readonly subjectId?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly onRefresh: () => void;
  readonly className?: string | undefined;
}) {
  const setReaction = useAtomCommand(pullRequestEnvironment.setReaction, {
    reportFailure: false,
  });
  return (
    <ReactionBar
      reactions={reactions}
      canReact={canReact}
      className={className}
      onReact={async (content, reacted) => {
        const result = await setReaction({
          environmentId,
          input: {
            ...reference,
            ...(subjectId === undefined ? {} : { subjectId }),
            content,
            reacted,
          },
        });
        if (result._tag === "Failure") return false;
        onRefresh();
        return true;
      }}
    />
  );
}
