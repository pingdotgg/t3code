import type { BotEmotionLabel } from "@t3tools/contracts";
import { formatBotMessageInspectorText, type BotSentMessageMeta } from "@t3tools/shared/toolOutput";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const BOT_EMOTION_DOT_CLASS: Readonly<Record<BotEmotionLabel, string>> = {
  neutral: "bg-muted-foreground/65",
  happy: "bg-success",
  excited: "bg-guest",
  thinking: "bg-info",
  surprised: "bg-violet-500 dark:bg-violet-400",
  concerned: "bg-warning",
  sad: "bg-info/60",
  apologetic: "bg-error",
};

const BOT_EMOTION_TEXT_CLASS: Readonly<Record<BotEmotionLabel, string>> = {
  neutral: "text-muted-foreground",
  happy: "text-success-foreground",
  excited: "text-guest-foreground",
  thinking: "text-info-foreground",
  surprised: "text-violet-600 dark:text-violet-300/90",
  concerned: "text-warning-foreground",
  sad: "text-muted-foreground",
  apologetic: "text-error-foreground",
};

export function botEmotionDotClass(emotion: BotEmotionLabel | undefined): string {
  return BOT_EMOTION_DOT_CLASS[emotion ?? "neutral"];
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
            <strong className={cn("font-medium", BOT_EMOTION_TEXT_CLASS[meta.emotion])}>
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
