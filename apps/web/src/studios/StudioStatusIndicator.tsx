import { useMessages } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import type { ThreadStatusLabelKind } from "~/sidebarThreadRow/ThreadStatusLabel";
import { studioStatusDotClassName, type StudioStatusEntry } from "./studioThreads";
import "./studioStatus.css";

function studioPillTone(kind: ThreadStatusLabelKind): string {
  switch (kind) {
    case "preparing":
    case "working":
      return "bg-info/12 text-info ring-info/25";
    case "waiting":
      return "bg-muted/75 text-muted-foreground ring-border/70";
    case "done":
      return "bg-success/14 text-success ring-success/35";
    case "approval":
    case "input":
    case "action":
    case "limited":
      return "bg-warning/14 text-warning ring-warning/35";
    case "request":
      return "bg-guest/14 text-guest ring-guest/35";
    case "failed":
      return "bg-error/14 text-error ring-error/35";
  }
}

function studioHaloTone(kind: ThreadStatusLabelKind): string {
  switch (kind) {
    case "preparing":
    case "working":
      return "bg-info/10 ring-1.5 ring-info/60";
    case "waiting":
      return "bg-muted/50 ring-1 ring-muted-foreground/45";
    case "done":
      return "bg-success/12 ring-1.5 ring-success/65";
    case "approval":
    case "input":
    case "action":
    case "limited":
      return "bg-warning/12 ring-1.5 ring-warning/70";
    case "request":
      return "bg-guest/12 ring-1.5 ring-guest/65";
    case "failed":
      return "bg-error/12 ring-1.5 ring-error/65";
  }
}

/**
 * Bespoke Studio console glyph: 3-bar live meter while working, 3-dot relay
 * while waiting, drawn emerald checkmark when finished, pulsing tally lamp
 * when needing input/approval, and a crisp fault mark on error.
 */
export function StudioStatusGlyph({
  kind,
  className,
}: {
  readonly kind: ThreadStatusLabelKind;
  readonly className?: string;
}) {
  if (kind === "working" || kind === "preparing") {
    return (
      <span
        aria-hidden
        className={cn("inline-flex h-2.5 w-3 shrink-0 items-end justify-center gap-0.5", className)}
      >
        <span
          ref={observeVisibleAnimation}
          data-visible-animation=""
          data-studio-meter="1"
          className="h-full w-0.5 rounded-full bg-info"
        />
        <span
          ref={observeVisibleAnimation}
          data-visible-animation=""
          data-studio-meter="2"
          className="h-full w-0.5 rounded-full bg-info"
        />
        <span
          ref={observeVisibleAnimation}
          data-visible-animation=""
          data-studio-meter="3"
          className="h-full w-0.5 rounded-full bg-info"
        />
      </span>
    );
  }

  if (kind === "waiting") {
    return (
      <span
        aria-hidden
        className={cn(
          "inline-flex h-2.5 w-3 shrink-0 items-center justify-center gap-0.5",
          className,
        )}
      >
        <span
          ref={observeVisibleAnimation}
          data-visible-animation=""
          data-studio-relay="1"
          className="size-0.75 rounded-full bg-muted-foreground"
        />
        <span
          ref={observeVisibleAnimation}
          data-visible-animation=""
          data-studio-relay="2"
          className="size-0.75 rounded-full bg-muted-foreground"
        />
        <span
          ref={observeVisibleAnimation}
          data-visible-animation=""
          data-studio-relay="3"
          className="size-0.75 rounded-full bg-muted-foreground"
        />
      </span>
    );
  }

  if (kind === "done") {
    return (
      <svg
        aria-hidden
        viewBox="0 0 12 12"
        fill="none"
        className={cn("size-3 shrink-0 text-success", className)}
      >
        <path
          d="M2.5 6.3 4.9 8.7 9.6 3.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray="12"
          data-studio-check=""
        />
      </svg>
    );
  }

  if (kind === "failed" || kind === "limited") {
    return (
      <svg
        aria-hidden
        viewBox="0 0 12 12"
        fill="none"
        className={cn(
          "size-3 shrink-0",
          kind === "failed" ? "text-error" : "text-warning",
          className,
        )}
      >
        <path d="M6 2.6v4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="6" cy="9.2" r="0.95" fill="currentColor" />
      </svg>
    );
  }

  const dotClass = studioStatusDotClassName(kind);
  return (
    <span
      aria-hidden
      className={cn("relative inline-flex size-3 shrink-0 items-center justify-center", className)}
    >
      <span
        ref={observeVisibleAnimation}
        data-visible-animation=""
        className={cn("size-2 rounded-full motion-safe:animate-status-pulse", dotClass)}
      />
    </span>
  );
}

/**
 * Compact Studio console capsule: purely iconographic (plus optional count when
 * multiple Studio threads share the state), distinct from regular text thread rows.
 */
export function StudioSignalPill({
  status,
  count,
  className,
}: {
  readonly status: StudioStatusEntry;
  readonly count?: number | undefined;
  readonly className?: string;
}) {
  const m = useMessages();
  const label = m(status.label);
  const showCount = count !== undefined && count > 1;
  return (
    <span
      role="status"
      data-testid="studio-signal-pill"
      data-studio-status={status.kind}
      aria-label={showCount ? `${label} (${count})` : label}
      className={cn(
        "inline-flex h-4.5 shrink-0 items-center gap-1 rounded-full px-1.5 ring-1 ring-inset",
        studioPillTone(status.kind),
        className,
      )}
    >
      <StudioStatusGlyph kind={status.kind} />
      {showCount ? (
        <span className="text-3xs leading-none font-semibold tabular-nums">{count}</span>
      ) : null}
    </span>
  );
}

/**
 * Frames a Studio's sidebar icon with a subtle status halo + corner beacon when
 * active, needing attention, failed, or newly finished. Clean when caught up.
 */
export function StudioIconHalo({
  status,
  className,
  children,
}: {
  readonly status: StudioStatusEntry | null;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const pulses =
    status !== null &&
    (status.kind === "approval" ||
      status.kind === "input" ||
      status.kind === "action" ||
      status.kind === "request");
  return (
    <span
      data-studio-halo={status?.kind ?? "idle"}
      className={cn(
        "relative flex shrink-0 items-center justify-center rounded-md transition-shadow",
        status !== null && studioHaloTone(status.kind),
        className,
      )}
    >
      {children}
      {status !== null ? (
        <span
          ref={pulses ? observeVisibleAnimation : undefined}
          data-visible-animation={pulses ? "" : undefined}
          aria-label={m(status.label)}
          className={cn(
            "absolute -top-0.5 -right-0.5 size-1.75 rounded-full ring-1 ring-sidebar",
            studioStatusDotClassName(status.kind),
            pulses && "motion-safe:animate-status-pulse",
          )}
        />
      ) : null}
    </span>
  );
}
