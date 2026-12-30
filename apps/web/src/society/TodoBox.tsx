/**
 * One to-do on the Board in the form its place gives it: a lifted live box for work under way, a
 * flat slip for the next few, a one-line chip for the rest, or the "+N more" chip. Zoomed out the
 * same element becomes a fixed-size caption, and further out a dot, so the map stays legible.
 */

import { BOX_SIZE, type BoxForm, type DetailLevel, isLivePhase } from "@t3tools/society/layout";
import type { FeedEntry, Todo, TodoPhase } from "@t3tools/society/protocol";
import { T, useGT } from "gt-react";
import { CheckIcon, ExternalLinkIcon, MessageSquareIcon, PlayIcon } from "lucide-react";

import { latestFeedLine, TodoFeed } from "./TodoFeed";
import { Badge, Button, cn } from "./ui";

const PHASE_DOT_CLASS: Record<TodoPhase, string> = {
  needs: "bg-warning",
  failed: "bg-destructive",
  working: "bg-primary",
  review: "bg-info",
  stopped: "bg-muted-foreground",
  idle: "bg-muted-foreground",
  handed: "bg-info",
  settled: "bg-muted-foreground",
  deleted: "bg-muted-foreground",
  open: "bg-muted-foreground/40",
  done: "bg-success",
};

export type PhaseTone = "warning" | "error" | "info" | "secondary" | "outline" | "success";

export function phaseTone(phase: TodoPhase): PhaseTone {
  switch (phase) {
    case "needs":
      return "warning";
    case "failed":
      return "error";
    case "working":
    case "review":
    case "handed":
      return "info";
    case "done":
      return "success";
    case "open":
      return "outline";
    default:
      return "secondary";
  }
}

export function PhaseMark({
  phase,
  className,
}: {
  readonly phase: TodoPhase;
  readonly className?: string | undefined;
}) {
  if (phase === "done") {
    return (
      <CheckIcon aria-hidden className={cn("size-3 shrink-0 text-success-foreground", className)} />
    );
  }
  return (
    <span
      aria-hidden
      className={cn("size-2 shrink-0 rounded-full", PHASE_DOT_CLASS[phase], className)}
    />
  );
}

export function PhaseWord({ phase }: { readonly phase: TodoPhase }) {
  switch (phase) {
    case "needs":
      return <T>Needs you</T>;
    case "failed":
      return <T>Failed</T>;
    case "working":
      return <T>Working</T>;
    case "review":
      return <T>In review</T>;
    case "stopped":
      return <T>Stopped</T>;
    case "idle":
      return <T>Idle</T>;
    case "handed":
      return <T>Handed over</T>;
    case "settled":
      return <T>Settled</T>;
    case "deleted":
      return <T>Agent deleted</T>;
    case "done":
      return <T>Done</T>;
    case "open":
      return <T>Not started</T>;
  }
}

export interface TodoBoxProps {
  readonly form: BoxForm;
  readonly detail?: DetailLevel | undefined;
  readonly far?: boolean | undefined;
  readonly todo?: Todo | undefined;
  readonly phase?: TodoPhase | undefined;
  readonly projectName?: string | null | undefined;
  readonly projectHue?: string | null | undefined;
  /** Live: the working agent's address. Handed over: who is briefing a task agent. */
  readonly who?: string | null | undefined;
  readonly prUrl?: string | null | undefined;
  readonly prLabel?: string | null | undefined;
  readonly feed?: readonly FeedEntry[] | undefined;
  readonly error?: string | null | undefined;
  /** A slip alone at the centre of a cluster keeps its title when zoomed out. */
  readonly centre?: boolean | undefined;
  readonly selected?: boolean | undefined;
  readonly saving?: boolean | undefined;
  readonly more?: { readonly count: number; readonly showingAll: boolean } | undefined;
  readonly onOpen?: ((id: string) => void) | undefined;
  readonly onStart?: ((id: string) => void) | undefined;
  readonly onDone?: ((id: string) => void) | undefined;
  readonly onPlan?: ((id: string) => void) | undefined;
  readonly onOpenChat?: ((id: string) => void) | undefined;
  readonly onToggleMore?: (() => void) | undefined;
}

export function TodoBox(props: TodoBoxProps) {
  const gt = useGT();
  const { form, todo, phase, detail = "boxes" } = props;

  if (form === "more") {
    const more = props.more;
    return (
      <button
        type="button"
        onClick={props.onToggleMore}
        className="flex h-full w-full items-center justify-center rounded-full border border-dashed border-border bg-card text-3xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        style={{ width: BOX_SIZE.more.w, height: BOX_SIZE.more.h }}
      >
        {more && !more.showingAll ? gt`+${{ count: more.count }} more` : <T>Show fewer</T>}
      </button>
    );
  }

  if (!todo || !phase) return null;

  const id = todo.id;
  const live = isLivePhase(phase);
  const handed = phase === "handed";
  const hue = props.projectHue ?? undefined;
  const latest = latestFeedLine(props.feed);

  if (detail === "map") {
    return (
      <button
        type="button"
        aria-label={todo.title}
        onClick={() => props.onOpen?.(id)}
        className="flex size-4 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className={cn(
            "rounded-full",
            PHASE_DOT_CLASS[phase],
            props.selected ? "size-2.5" : "size-1.5",
          )}
        />
      </button>
    );
  }

  if (detail === "captions") {
    if (form === "later") {
      return (
        <span aria-hidden className={cn("block size-1.5 rounded-full", PHASE_DOT_CLASS[phase])} />
      );
    }
    return (
      <button
        type="button"
        onClick={() => props.onOpen?.(id)}
        className={cn(
          "flex max-w-56 flex-col items-start gap-0.5 rounded-md border bg-card/95 px-1.5 py-1 text-left shadow-sm transition-colors hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.selected ? "border-primary" : "border-border",
        )}
      >
        <span className="flex min-w-0 max-w-full items-center gap-1">
          <PhaseMark phase={phase} />
          <span className="truncate text-3xs font-medium text-foreground">{todo.title}</span>
        </span>
        {!props.far && form === "live" ? (
          <span className="line-clamp-1 text-3xs text-muted-foreground">
            {latest ?? <PhaseWord phase={phase} />}
          </span>
        ) : null}
      </button>
    );
  }

  if (form === "later") {
    return (
      <div
        className={cn(
          "flex h-full w-full items-center gap-1.5 rounded-full border bg-card px-2 shadow-xs",
          props.selected ? "border-primary" : "border-border",
        )}
        style={{ width: BOX_SIZE.later.w, height: BOX_SIZE.later.h }}
      >
        <PhaseMark phase={phase} />
        <button
          type="button"
          onClick={() => props.onOpen?.(id)}
          className="min-w-0 flex-1 truncate rounded-sm text-left text-3xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {todo.title}
        </button>
        {phase === "open" && props.onStart ? (
          <Button
            size="icon-tiny"
            variant="ghost-muted"
            aria-label={gt`Start`}
            disabled={props.saving}
            onClick={() => props.onStart?.(id)}
          >
            <PlayIcon aria-hidden />
          </Button>
        ) : (
          <Button
            size="icon-tiny"
            variant="ghost-muted"
            aria-label={gt`Mark done`}
            disabled={props.saving}
            onClick={() => props.onDone?.(id)}
          >
            <CheckIcon aria-hidden />
          </Button>
        )}
      </div>
    );
  }

  if (form === "next") {
    return (
      <div
        className={cn(
          "flex h-full w-full flex-col justify-between gap-1 rounded-lg border bg-card px-2 py-1.5 shadow-xs",
          props.selected ? "border-primary" : "border-border",
          live && "border-info/40",
        )}
        style={{ width: BOX_SIZE.next.w, height: BOX_SIZE.next.h }}
      >
        <button
          type="button"
          onClick={() => props.onOpen?.(id)}
          className="flex min-w-0 items-start gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {props.projectName && hue ? (
            <span
              aria-hidden
              className="mt-1 size-1.5 shrink-0 rounded-full"
              style={{ background: hue }}
            />
          ) : (
            <PhaseMark phase={phase} className="mt-1" />
          )}
          <span className="line-clamp-2 min-w-0 flex-1 text-xs font-medium leading-4 text-foreground">
            {todo.title}
          </span>
        </button>
        <div className="flex min-w-0 items-center gap-1">
          {handed || live ? (
            <>
              <Badge variant={phaseTone(phase)} size="sm">
                <PhaseWord phase={phase} />
              </Badge>
              <span className="min-w-0 flex-1" />
              {props.onOpenChat ? (
                <Button size="micro" variant="outline" onClick={() => props.onOpenChat?.(id)}>
                  <ExternalLinkIcon aria-hidden />
                  <T>Open</T>
                </Button>
              ) : null}
              <Button
                size="micro"
                variant="ghost"
                disabled={props.saving}
                onClick={() => props.onDone?.(id)}
              >
                <CheckIcon aria-hidden />
                <T>Done</T>
              </Button>
            </>
          ) : (
            <>
              <Button
                size="micro"
                variant="outline"
                disabled={props.saving}
                onClick={() => props.onPlan?.(id)}
              >
                <MessageSquareIcon aria-hidden />
                <T>Plan</T>
              </Button>
              <span className="min-w-0 flex-1" />
              <Button
                size="micro"
                variant="ghost"
                disabled={props.saving}
                onClick={() => props.onDone?.(id)}
              >
                <CheckIcon aria-hidden />
                <T>Done</T>
              </Button>
              <Button
                size="micro"
                variant="default"
                disabled={props.saving}
                onClick={() => props.onStart?.(id)}
              >
                <PlayIcon aria-hidden />
                <T>Start</T>
              </Button>
            </>
          )}
        </div>
        {props.error ? (
          <span role="alert" className="line-clamp-1 text-3xs text-destructive">
            {props.error}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex h-full w-full flex-col gap-1.5 rounded-xl border bg-card p-2.5 shadow-md",
        props.selected ? "border-primary ring-2 ring-primary/30" : "border-border",
        phase === "needs" && !props.selected && "border-warning/60",
        phase === "failed" && !props.selected && "border-destructive/60",
      )}
      style={{ width: BOX_SIZE.live.w, height: BOX_SIZE.live.h }}
    >
      <div className="flex shrink-0 items-start gap-1.5">
        <button
          type="button"
          onClick={() => props.onOpen?.(id)}
          className="min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {props.projectName ? (
            <span className="flex items-center gap-1 text-3xs font-medium text-muted-foreground">
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full"
                style={{ background: hue }}
              />
              <span className="truncate">{props.projectName}</span>
            </span>
          ) : null}
          <span className="line-clamp-2 text-xs font-semibold leading-4 text-foreground">
            {todo.title}
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-0.5">
          {props.onPlan ? (
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Plan`}
              onClick={() => props.onPlan?.(id)}
            >
              <MessageSquareIcon aria-hidden />
            </Button>
          ) : null}
          {props.onOpenChat ? (
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Open chat`}
              onClick={() => props.onOpenChat?.(id)}
            >
              <ExternalLinkIcon aria-hidden />
            </Button>
          ) : null}
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Mark done`}
            disabled={props.saving}
            onClick={() => props.onDone?.(id)}
          >
            <CheckIcon aria-hidden />
          </Button>
        </div>
      </div>
      <div className="flex min-w-0 shrink-0 items-center gap-1.5 text-3xs text-muted-foreground">
        <Badge variant={phaseTone(phase)} size="sm">
          <PhaseWord phase={phase} />
        </Badge>
        {props.who ? <span className="truncate font-mono">{props.who}</span> : null}
        <span className="min-w-0 flex-1" />
        {props.prUrl ? (
          <a
            href={props.prUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex shrink-0 items-center gap-0.5 font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ExternalLinkIcon aria-hidden className="size-3" />
            {props.prLabel ?? props.prUrl}
          </a>
        ) : null}
      </div>
      {todo.body.trim().length > 0 ? (
        <p className="line-clamp-2 shrink-0 text-3xs leading-4 text-muted-foreground">
          {todo.body}
        </p>
      ) : null}
      <div className="min-h-0 flex-1">
        <TodoFeed entries={props.feed} />
      </div>
      {props.error ? (
        <p role="alert" className="line-clamp-1 shrink-0 text-3xs text-destructive">
          {props.error}
        </p>
      ) : null}
      <div className="flex shrink-0 items-center gap-1">
        {props.onOpenChat ? (
          <Button size="micro" variant="outline" onClick={() => props.onOpenChat?.(id)}>
            <ExternalLinkIcon aria-hidden />
            <T>Open chat</T>
          </Button>
        ) : null}
        {props.onPlan ? (
          <Button size="micro" variant="ghost" onClick={() => props.onPlan?.(id)}>
            <MessageSquareIcon aria-hidden />
            <T>Plan</T>
          </Button>
        ) : null}
        <span className="min-w-0 flex-1" />
        <Button
          size="micro"
          variant="ghost"
          disabled={props.saving}
          onClick={() => props.onDone?.(id)}
        >
          <CheckIcon aria-hidden />
          <T>Mark done</T>
        </Button>
      </div>
    </div>
  );
}
