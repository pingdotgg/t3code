import {
  BOT_EMOTION_DOT_TONE,
  BOT_EMOTION_TEXT_TONE,
  type BotEmotionTone,
} from "@t3tools/client-runtime/bot-bubble-colors";
import type { BotEmotionLabel } from "@t3tools/contracts";
import { formatBotMessageInspectorText, type BotSentMessageMeta } from "@t3tools/shared/toolOutput";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const DOT_TONE_CLASS: Readonly<Record<BotEmotionTone, string>> = {
  muted: "bg-muted-foreground",
  secondary: "bg-secondary-label",
  emerald: "bg-emerald-600 dark:bg-emerald-400",
  fuchsia: "bg-fuchsia-600 dark:bg-fuchsia-300",
  sky: "bg-sky-600 dark:bg-sky-400",
  violet: "bg-violet-600 dark:bg-violet-400",
  warning: "bg-warning-foreground",
  amber: "bg-amber-700 dark:bg-amber-300",
  rose: "bg-rose-600 dark:bg-rose-400",
};

const TEXT_TONE_CLASS: Readonly<Record<BotEmotionTone, string>> = {
  muted: "text-muted-foreground",
  secondary: "text-secondary-label",
  emerald: "text-emerald-600 dark:text-emerald-400",
  fuchsia: "text-fuchsia-600 dark:text-fuchsia-300",
  sky: "text-sky-600 dark:text-sky-400",
  violet: "text-violet-600 dark:text-violet-400",
  warning: "text-warning-foreground",
  amber: "text-amber-700 dark:text-amber-300",
  rose: "text-rose-600 dark:text-rose-400",
};

export function botEmotionDotClass(emotion: BotEmotionLabel | undefined): string {
  return DOT_TONE_CLASS[BOT_EMOTION_DOT_TONE[emotion ?? "neutral"]];
}

export function BotEmotionDotButton({
  meta,
  expanded,
  onToggle,
  className,
}: {
  readonly meta: BotSentMessageMeta;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const label = meta.emotion
    ? gt`Bot message tone: ${{ emotion: meta.emotion }}`
    : gt`Bot message details`;
  const tooltip = formatBotMessageInspectorText(meta);

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          onClick={onToggle}
          aria-label={label}
          aria-expanded={expanded}
          data-slot="bot-emotion-dot"
          data-bot-emotion={meta.emotion ?? "neutral"}
          className={cn(
            "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            className,
          )}
        />
      }
      label={tooltip}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full transition-transform",
          botEmotionDotClass(meta.emotion),
          expanded && "scale-125",
        )}
      />
    </SharedTooltipTrigger>
  );
}

export function BotEmotionInspector({
  meta,
  className,
}: {
  readonly meta: BotSentMessageMeta;
  readonly className?: string;
}) {
  return (
    <div
      data-slot="bot-emotion-inspector"
      className={cn(
        "mt-1.5 inline-flex max-w-full flex-wrap items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 font-mono text-2xs text-muted-foreground",
        className,
      )}
    >
      <span>send_message</span>
      {meta.emotion !== undefined ? (
        <>
          <span aria-hidden>·</span>
          <span>
            emotion:{" "}
            <strong
              className={cn("font-medium", TEXT_TONE_CLASS[BOT_EMOTION_TEXT_TONE[meta.emotion]])}
            >
              {meta.emotion}
            </strong>
          </span>
        </>
      ) : null}
      <span aria-hidden>·</span>
      <span>final: {meta.final ? "true" : "false"}</span>
    </div>
  );
}
