import { formatModelSlugName } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { tickLiveDuration } from "../../lib/tickTextContent";
import { cn } from "../../lib/utils";

export const FLOATING_BOT_WORK_CLOSED_LIMIT = 20;

export function formatFloatingBotModelName(slug: string | null | undefined): string | null {
  if (!slug) return null;
  return formatModelSlugName(slug.slice(slug.lastIndexOf("/") + 1));
}

export function FloatingBotWorkNote({ children }: { readonly children: string }) {
  return <p className="py-2.5 text-2xs leading-relaxed text-muted-foreground">{children}</p>;
}

export function FloatingBotWorkSectionHeader({
  title,
  count,
  trailing,
  action,
}: {
  readonly title: string;
  readonly count?: number;
  readonly trailing?: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex min-h-8 items-end gap-1.5 pt-3 pb-1.5">
      <h3 className="text-2xs font-medium text-muted-foreground">{title}</h3>
      {count === undefined ? null : (
        <span className="text-2xs text-muted-foreground/80 tabular-nums">{count}</span>
      )}
      {trailing === undefined && action === undefined ? null : <div className="flex-1" />}
      {trailing === undefined ? null : (
        <span className="text-2xs text-muted-foreground tabular-nums">{trailing}</span>
      )}
      {action}
    </div>
  );
}

export function FloatingBotWorkCollapsibleHeader({
  title,
  count,
  expanded,
  onToggle,
}: {
  readonly title: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="flex min-h-8 w-full cursor-pointer items-end gap-1.5 pt-3 pb-1.5 text-left transition-opacity hover:opacity-80"
    >
      <span className="text-2xs font-medium text-muted-foreground">{title}</span>
      <span className="text-2xs text-muted-foreground/80 tabular-nums">{count}</span>
      <span className="flex-1" aria-hidden />
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "mb-0.5 size-3 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
          expanded && "rotate-90",
        )}
      />
    </button>
  );
}

export function FloatingBotWorkShowMore({
  count,
  onPress,
}: {
  readonly count: number;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      onClick={onPress}
      className="flex min-h-8 w-full cursor-pointer items-center py-1 text-left text-2xs font-medium text-muted-foreground transition-opacity hover:text-foreground"
    >
      {gt`Show ${{ count }} more`}
    </button>
  );
}

export interface FloatingBotSegmentedOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly accessibilityLabel?: string;
}

/** Translucent segmented control modeled on mobile's `SegmentedControl`. */
export function FloatingBotSegmentedBar<T extends string>({
  role = "radiogroup",
  size = "default",
  selected,
  onSelect,
  options,
}: {
  readonly role?: "tablist" | "radiogroup";
  readonly size?: "default" | "compact";
  readonly selected: T;
  readonly onSelect: (value: T) => void;
  readonly options: ReadonlyArray<FloatingBotSegmentedOption<T>>;
}) {
  return (
    <div
      role={role}
      className={cn(
        "flex w-full items-center gap-0.5 rounded-xl bg-foreground/[0.06] p-0.5 dark:bg-white/[0.08]",
        size === "compact" ? "h-7" : "h-8",
      )}
    >
      {options.map((option) => {
        const active = option.value === selected;
        return (
          <button
            key={option.value}
            type="button"
            role={role === "tablist" ? "tab" : "radio"}
            aria-selected={role === "tablist" ? active : undefined}
            aria-checked={role === "radiogroup" ? active : undefined}
            aria-label={option.accessibilityLabel}
            onClick={() => onSelect(option.value)}
            className={cn(
              "flex h-full min-w-0 flex-1 cursor-pointer items-center justify-center truncate rounded-lg px-1.5 font-medium transition-colors",
              size === "compact" ? "text-3xs" : "text-2xs",
              active
                ? "bg-background/85 text-foreground shadow-xs dark:bg-white/[0.15]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span className="truncate">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Zero-rerender live duration counter modeled on mobile's `WorkingFor`. */
export function FloatingBotElapsedDuration({ startedAt }: { readonly startedAt: string | null }) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const startedAtMs = startedAt === null ? null : Date.parse(startedAt);
  if (startedAtMs === null || Number.isNaN(startedAtMs)) return null;
  return (
    <span
      ref={tickLiveDuration(startedAtMs, messages, locale)}
      className="shrink-0 text-3xs text-muted-foreground tabular-nums"
    />
  );
}
