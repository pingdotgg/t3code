import { T, Var } from "gt-react";

import { cn } from "~/lib/utils";
import type { ThreadStatusLabelKind } from "~/sidebarThreadRow/ThreadStatusLabel";
import { studioStatusDotClassName, type StudioStatusEntry } from "./studioThreads";

function studioPillTone(kind: ThreadStatusLabelKind): string {
  switch (kind) {
    case "preparing":
    case "working":
      return "border-info/30 bg-info/12 text-info";
    case "waiting":
      return "border-border/80 bg-muted/70 text-muted-foreground";
    case "done":
      return "border-success/35 bg-success/12 text-success";
    case "approval":
    case "input":
    case "action":
    case "limited":
      return "border-warning/35 bg-warning/12 text-warning";
    case "request":
      return "border-guest/35 bg-guest/12 text-guest";
    case "failed":
      return "border-error/35 bg-error/12 text-error";
  }
}

function StudioSignalText({
  kind,
  count,
}: {
  readonly kind: ThreadStatusLabelKind;
  readonly count: number | undefined;
}) {
  const plural = count !== undefined && count > 1;
  switch (kind) {
    case "preparing":
    case "working":
      return plural ? (
        <T>
          <Var>{count}</Var> live
        </T>
      ) : (
        <T>Live</T>
      );
    case "waiting":
      return plural ? (
        <T>
          <Var>{count}</Var> waiting
        </T>
      ) : (
        <T>Waiting</T>
      );
    case "done":
      return plural ? (
        <T>
          <Var>{count}</Var> ready
        </T>
      ) : (
        <T>Ready</T>
      );
    case "approval":
    case "input":
    case "action":
    case "request":
      return plural ? (
        <T>
          <Var>{count}</Var> needs you
        </T>
      ) : (
        <T>Needs you</T>
      );
    case "limited":
      return plural ? (
        <T>
          <Var>{count}</Var> limited
        </T>
      ) : (
        <T>Limited</T>
      );
    case "failed":
      return plural ? (
        <T>
          <Var>{count}</Var> failed
        </T>
      ) : (
        <T>Failed</T>
      );
  }
}

/**
 * Static, animation-free Studio status mark designed to stay crisp inside the
 * translucent Electron sidebar (where CSS animations are intentionally off).
 */
export function StudioStatusGlyph({
  kind,
  className,
}: {
  readonly kind: ThreadStatusLabelKind;
  readonly className?: string;
}) {
  if (kind === "waiting") {
    return (
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full border border-muted-foreground", className)}
      />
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

  return (
    <span
      aria-hidden
      className={cn("size-1.5 shrink-0 rounded-full", studioStatusDotClassName(kind), className)}
    />
  );
}

/**
 * Compact Studio status pill: Live, Waiting, Ready, Needs you, Failed, or Limited.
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
  return (
    <span
      role="status"
      data-testid="studio-signal-pill"
      data-studio-status={status.kind}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-2 text-2xs leading-none font-medium whitespace-nowrap",
        studioPillTone(status.kind),
        className,
      )}
    >
      <StudioStatusGlyph kind={status.kind} />
      <StudioSignalText kind={status.kind} count={count} />
    </span>
  );
}
