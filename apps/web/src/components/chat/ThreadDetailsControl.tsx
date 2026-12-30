import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { part, plural, T, useGT } from "gt-react";
import type { ComponentProps } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  THREAD_DETAILS_PANEL_ROW_CLASS,
  THREAD_DETAILS_PANEL_SELECT_ROW_CLASS,
  THREAD_DETAILS_PANEL_INLINE_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_PRIMARY_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SECONDARY_CLASS,
  THREAD_DETAILS_PANEL_ICON_ACTION_CLASS,
  THREAD_DETAILS_PANEL_META_ACTION_CLASS,
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_SELECT_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SELECT_ICON_CLASS,
} from "./threadDetailsPanelStyles";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

const parts = {
  row: THREAD_DETAILS_PANEL_ROW_CLASS,
  backgroundAgent:
    "group/subagent h-5.5 pointer-coarse:h-8 w-full min-w-0 justify-start gap-1.5 rounded-md border-transparent bg-transparent px-1.5 text-left text-xs font-normal text-muted-foreground shadow-none hover:!bg-black/[0.035] data-pressed:!bg-black/[0.035] dark:hover:!bg-white/[0.08] dark:data-pressed:!bg-white/[0.08] data-popup-open:bg-black/[0.035] dark:data-popup-open:bg-white/[0.08]",
  inlinePrimary: cn(
    THREAD_DETAILS_PANEL_INLINE_CLASS,
    "flex-1 justify-start hover:text-foreground max-sm:h-auto max-sm:min-h-8 max-sm:py-1.5",
  ),
  inlineMeta: cn(THREAD_DETAILS_PANEL_INLINE_CLASS, "w-8 justify-center"),
  title: cn(
    THREAD_DETAILS_PANEL_ROW_CLASS,
    "h-auto min-h-8 items-start pt-1.5 pb-0 disabled:opacity-100 sm:h-auto [&>svg]:mt-px",
  ),
  checks: cn(THREAD_DETAILS_PANEL_META_ACTION_CLASS, "min-w-0 shrink border-0 font-normal"),
  select: THREAD_DETAILS_PANEL_SELECT_ROW_CLASS,
  primary: THREAD_DETAILS_PANEL_SPLIT_PRIMARY_CLASS,
  secondary: THREAD_DETAILS_PANEL_SPLIT_SECONDARY_CLASS,
  icon: THREAD_DETAILS_PANEL_ICON_ACTION_CLASS,
  meta: THREAD_DETAILS_PANEL_META_ACTION_CLASS,
};

export function ThreadDetailsControl({
  panel = true,
  part = "row",
  multiline = false,
  tone = "default",
  className,
  children,
  size = "default",
  variant = "default",
  render,
  ...props
}: ComponentProps<typeof Button> & {
  panel?: boolean;
  part?: keyof typeof parts;
  multiline?: boolean;
  tone?: "default" | "muted" | "primary" | "destructive";
}) {
  const control = useRender({
    defaultTagName: "button",
    render,
    props: mergeProps<"button">(
      {
        type: render ? undefined : "button",
        // The touch target stays centered within the panel's 32px rows; spilling past them makes scrolling lists overflow.
        className: cn(
          "relative inline-flex shrink-0 cursor-pointer items-center whitespace-nowrap border outline-none transition-[box-shadow,scale] [&:is(:hover,:active):not([aria-haspopup]):not(:disabled):not([aria-disabled=true])]:will-change-[scale] [&:active:not([aria-haspopup])]:scale-[0.97] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 disabled:pointer-events-none disabled:opacity-64 aria-disabled:cursor-not-allowed aria-disabled:opacity-64 [&_svg]:shrink-0",
          parts[part],
          multiline && "h-auto min-h-8 py-1.5 disabled:opacity-100 sm:h-auto",
          tone === "muted" && "text-muted-foreground hover:text-foreground/80",
          tone === "primary" &&
            // The row surface forces a faint hover fill with !important; the pill keeps its own.
            "bg-black/[0.035] text-foreground/80 hover:text-foreground hover:!bg-black/[0.06] data-pressed:!bg-black/[0.06] dark:bg-white/[0.08] dark:hover:!bg-white/[0.12] dark:data-pressed:!bg-white/[0.12]",
          tone === "destructive" &&
            "text-destructive hover:text-destructive data-pressed:text-destructive",
          // Keep the inset focus ring clear of the 20px PR labels.
          (part === "checks" ||
            (part === "meta" && (tone === "primary" || tone === "destructive"))) &&
            "h-5 focus-visible:ring-1 focus-visible:ring-offset-0 pointer-coarse:h-8",
          part === "meta" &&
            tone === "destructive" &&
            "bg-destructive/10 hover:!bg-destructive/16 data-pressed:!bg-destructive/16 dark:hover:!bg-destructive/16 dark:data-pressed:!bg-destructive/16",
          className,
        ),
      },
      props,
      {
        children:
          part === "select" ? (
            <>
              <span data-slot="select-label" className={THREAD_DETAILS_PANEL_SELECT_LABEL_CLASS}>
                {children}
              </span>
              <span data-slot="select-icon" className={THREAD_DETAILS_PANEL_SELECT_ICON_CLASS}>
                <ChevronDownIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
              </span>
            </>
          ) : (
            children
          ),
      },
    ),
  });
  if (!panel) {
    return (
      <Button
        {...props}
        render={render}
        size={multiline ? "sm-multiline" : size}
        variant={variant}
        className={className}
      >
        {children}
      </Button>
    );
  }
  return control;
}

// Languages such as German inflect "more" for the noun it stands for, so the neuter nouns
// need a message of their own.
export function ThreadDetailsMoreLabel({
  count,
  items,
}: {
  count: number;
  items?: "issues" | "repositories" | undefined;
}) {
  const gt = useGT();
  if (items) {
    return gt({ context: "issues or repositories" })`${plural(
      { count },
      {
        one: part`Show ${{ count }} more`,
        other: part`Show ${{ count }} more`,
      },
    )}`;
  }
  return gt`${plural(
    { count },
    {
      one: part`Show ${{ count }} more`,
      other: part`Show ${{ count }} more`,
    },
  )}`;
}

export function ThreadDetailsMoreButton({
  expanded,
  remaining,
  items,
  onToggle,
}: {
  expanded: boolean;
  remaining: number;
  items?: "issues";
  onToggle: () => void;
}) {
  const Icon = expanded ? ChevronUpIcon : ChevronDownIcon;
  return (
    <ThreadDetailsControl
      variant="ghost"
      size="sm"
      aria-expanded={expanded}
      onClick={onToggle}
      tone="muted"
      className="w-full active:scale-100"
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      {expanded ? <T>Show less</T> : <ThreadDetailsMoreLabel count={remaining} items={items} />}
    </ThreadDetailsControl>
  );
}
