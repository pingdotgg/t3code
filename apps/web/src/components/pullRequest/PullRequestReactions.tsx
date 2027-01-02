import { useAtomCommand } from "~/state/use-atom-command";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import { SmilePlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { cn } from "~/lib/utils";
import { pullRequestEnvironment } from "~/state/pullRequests";

import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  applyPendingPullRequestReactions,
  EMPTY_PENDING_REACTIONS,
  PULL_REQUEST_REACTION_ORDER,
  pullRequestReactionEmoji,
  pullRequestReactionName,
  pullRequestReactionTooltip,
  retainPendingPullRequestReactions,
  togglePullRequestReaction,
} from "@t3tools/client-runtime/pull-request-reactions";

const PILL_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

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
  const [pickerMounted, setPickerMounted] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerTriggerRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(EMPTY_PENDING_REACTIONS);
  const values = retainPendingPullRequestReactions(reactions, pending);
  if (values.size !== pending.size) setPending(values);
  const shown = applyPendingPullRequestReactions(reactions, values);

  const toggle = async (content: PullRequestReactionContent, reacted: boolean) => {
    const saved = await togglePullRequestReaction(content, reacted, onReact, setPending);
    if (saved) return;
    toastManager.add({ type: "error", title: messages(msg("The reaction could not be saved")) });
  };

  if (shown.length === 0 && !canReact) return null;

  const pickerButtonProps = {
    type: "button",
    "aria-label": gt`Add a reaction`,
    className: cn(
      PILL_CLASS,
      "border-border/70 px-1.5 text-muted-foreground hover:border-primary/60 hover:text-foreground",
    ),
    children: <SmilePlusIcon aria-hidden className="size-3.5" />,
  } as const;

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

      {canReact && !pickerMounted ? (
        // Even a closed popover adds render work to every comment, so the first press mounts it.
        <button
          {...pickerButtonProps}
          aria-haspopup="dialog"
          aria-expanded={false}
          onClick={(event) => {
            const button = event.currentTarget;
            const hadFocus = button.ownerDocument.activeElement === button;
            // Mounted closed first, because Base UI skips the opening animation of one mounted open.
            flushSync(() => setPickerMounted(true));
            // Replacing the focused button would otherwise drop focus to the page.
            if (hadFocus) pickerTriggerRef.current?.focus({ preventScroll: true });
            setPickerOpen(true);
          }}
        />
      ) : null}
      {canReact && pickerMounted ? (
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger ref={pickerTriggerRef} render={<button {...pickerButtonProps} />} />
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
