import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";
import { TV_ACTION, TV_GLASS, TV_MUTED, TvButton } from "./TvControls";

export function TvPage({
  path,
  title,
  description,
  actions,
  children,
}: {
  path: string;
  title: string;
  description: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto p-2 wrap-anywhere 2xl:gap-4 2xl:p-5">
      <header
        className={`${TV_GLASS} silk-hairline-top flex shrink-0 flex-wrap items-end justify-between gap-3 px-4 py-3 2xl:px-6`}
      >
        <div className="min-w-0 space-y-1">
          <div className="font-mono text-tv-small text-(--silk-violet)">{path}</div>
          <h1 className="text-tv-title font-bold">{title}</h1>
          <p className={TV_MUTED}>{description}</p>
        </div>
        {actions}
      </header>
      {children}
    </div>
  );
}

export function TvCard({ className, children }: { className?: string; children: ReactNode }) {
  return <section className={cn(TV_GLASS, "min-w-0 p-4 2xl:p-6", className)}>{children}</section>;
}

export function TvChangeRow({
  details,
  projectIcon,
  status,
  title,
  selected,
  onSelect,
  children,
}: {
  details: string;
  projectIcon?: ReactNode;
  status: ReactNode;
  title: string;
  selected: boolean;
  onSelect: () => void;
  children?: ReactNode;
}) {
  return (
    <TvButton
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "h-auto shrink-0 flex-col items-stretch justify-start gap-1.5 bg-transparent bg-(image:--silk-settings-card-bg) p-3.5 text-start aria-pressed:bg-tv-selection",
        selected && "silk-hairline-top",
      )}
    >
      <span className="flex min-w-0 items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 items-center gap-1.5 font-normal text-tv-muted">
          {projectIcon}
          <span className="truncate">{details}</span>
        </span>
        <span className="max-w-[55%] shrink-0 truncate rounded-full bg-(--silk-surface-selected) px-2 py-0.5 text-(--silk-violet)">
          {status}
        </span>
      </span>
      <span className="line-clamp-2 text-tv-base leading-snug font-semibold text-tv-ink">
        {title}
      </span>
      {children ? (
        <span className="flex flex-wrap items-center gap-1.5 text-xs font-normal text-tv-muted">
          {children}
        </span>
      ) : null}
    </TvButton>
  );
}

export function TvEmpty({
  children,
  pending = false,
  retry,
}: {
  children: ReactNode;
  pending?: boolean;
  retry?: (() => void) | undefined;
}) {
  return (
    <div role="status" className={cn(TV_GLASS, TV_MUTED, "grid justify-items-start gap-3 p-5")}>
      {pending ? <T>Loading from host…</T> : children}
      {!pending && retry ? (
        <TvButton onClick={retry}>
          <T>Retry</T>
        </TvButton>
      ) : null}
    </div>
  );
}

export function TvNoHost() {
  return (
    <TvEmpty>
      <T>Connect a host to view its data.</T>
      <Link to="/tv/settings" className={TV_ACTION}>
        <T>Manage hosts</T>
      </Link>
    </TvEmpty>
  );
}

export function tvExternalUrl(value: string | null | undefined) {
  if (!value) return undefined;
  const url = URL.canParse(value) ? new URL(value) : null;
  return url?.protocol === "https:" || url?.protocol === "http:" ? url.href : undefined;
}
