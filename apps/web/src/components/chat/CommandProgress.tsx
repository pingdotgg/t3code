import type { CommandProgressView } from "@t3tools/client-runtime/state/command-output";
import {
  commandProgressCount,
  commandProgressFailed,
  commandProgressMeta,
  commandProgressPercent,
  commandProgressRate,
  commandProgressSource,
  commandQuietHint,
  commandTimeLeft,
  hasCommandProgress,
} from "@t3tools/client-runtime/state/command-progress-display";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2CommandProgress } from "@t3tools/contracts/orchestrationV2";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useLocale, useMessages } from "gt-react";

import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

export interface CommandProgressTarget {
  readonly environmentId: EnvironmentId;
  /** Absent for rows without a command item. */
  readonly command: { readonly threadId: ThreadId; readonly itemId: TurnItemId } | null;
}

const commandProgressStreamingAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .commandProgress === true,
  ).pipe(Atom.withLabel(`web-command-progress-streaming:${environmentId}`)),
);

export function useCommandProgressStreaming(environmentId: EnvironmentId): boolean {
  return useAtomValue(commandProgressStreamingAtomFamily(environmentId));
}

/** Parsed progress of a background command; one shared subscription per command, no output text. */
function useCommandProgress({ environmentId, command }: CommandProgressTarget) {
  const streams = useCommandProgressStreaming(environmentId);
  return useEnvironmentQuery<CommandProgressView, unknown>(
    command && streams
      ? orchestrationEnvironment.v2.commandProgress({
          environmentId,
          input: { ...command, mode: "progress" },
        })
      : null,
  ).data;
}

function ProgressBar(props: { readonly fraction: number | undefined; readonly label: string }) {
  const { fraction, label } = props;
  if (fraction === undefined) {
    // Static stripes for a count with no total; a moving bar would repaint every frame.
    return (
      <div
        role="progressbar"
        aria-label={label}
        className="progress-stripes h-0.5 min-w-0 flex-1 rounded-full opacity-60 forced-colors:border"
      />
    );
  }
  const percent = commandProgressPercent(fraction);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className="h-0.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted forced-colors:border"
    >
      <div
        className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out motion-reduce:transition-none forced-colors:bg-[Highlight]"
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}

function StallHint(props: { readonly lastOutputAt: number; readonly className?: string }) {
  const { lastOutputAt } = props;
  const resolve = useMessages();
  return (
    <span
      className={cn("shrink-0 text-warning-foreground empty:hidden", props.className)}
      ref={tickTextContent((nowMs) => commandQuietHint(lastOutputAt, nowMs, resolve), true)}
    />
  );
}

function TimeLeft({ etaAt }: { readonly etaAt: number }) {
  const resolve = useMessages();
  return (
    <span
      className="shrink-0 tabular-nums empty:hidden"
      ref={tickTextContent((nowMs) => commandTimeLeft(etaAt, nowMs, resolve), true)}
    />
  );
}

function ProgressMeta(props: {
  readonly progress: OrchestrationV2CommandProgress;
  readonly etaAt: number | undefined;
}) {
  const resolve = useMessages();
  const locale = useLocale();
  const meta = commandProgressMeta(props.progress, resolve, locale);
  const rate = commandProgressRate(props.progress, resolve, locale);
  const failed = commandProgressFailed(props.progress, resolve);
  return (
    <>
      {meta ? <span className="min-w-0 truncate tabular-nums">{meta}</span> : null}
      {rate ? <span className="shrink-0 tabular-nums">{rate}</span> : null}
      {failed ? <span className="shrink-0 text-destructive-foreground">{failed}</span> : null}
      {props.etaAt === undefined ? null : <TimeLeft etaAt={props.etaAt} />}
    </>
  );
}

/**
 * Bar and meta line under a background command, with a quiet-output hint for awaited work.
 * Renders nothing for commands without determinate progress that are not stalled.
 */
export function CommandProgressDetail(props: {
  readonly target: CommandProgressTarget;
  readonly awaited: boolean;
  readonly layout: "line" | "row";
  readonly className?: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const view = useCommandProgress(props.target);
  const progress = view?.progress;
  const fraction = progress?.fraction;
  const lastOutputAt = view?.lastOutputAt;
  const stall = props.awaited && lastOutputAt !== undefined;
  if (!progress || !hasCommandProgress(progress)) {
    // Hidden while empty, so a quiet row keeps no padding until the hint shows.
    return stall ? (
      <StallHint lastOutputAt={lastOutputAt} className={cn("block text-xs", props.className)} />
    ) : null;
  }
  const label = gt`Command progress`;
  const source = commandProgressSource(progress, resolve);
  const hint = stall ? <StallHint lastOutputAt={lastOutputAt} /> : null;
  if (props.layout === "row") {
    return (
      <div className={cn("flex items-center gap-2 text-xs text-muted-foreground", props.className)}>
        <ProgressBar fraction={fraction} label={label} />
        <ProgressMeta progress={progress} etaAt={view?.etaAt} />
        {hint}
      </div>
    );
  }
  return (
    <div className={cn("space-y-1 text-xs text-muted-foreground", props.className)}>
      <div className="flex">
        <ProgressBar fraction={fraction} label={label} />
      </div>
      <div className="flex min-w-0 items-baseline gap-2">
        <ProgressMeta progress={progress} etaAt={view?.etaAt} />
        {hint}
        {source ? (
          <span className="ms-auto shrink-0 text-muted-foreground/60">{source}</span>
        ) : null}
      </div>
    </div>
  );
}

/** The command's last output line, for a row that has no count to show. */
export function CommandLastLine({ target }: { readonly target: CommandProgressTarget }) {
  const progress = useCommandProgress(target)?.progress;
  if (!progress?.lastLine || hasCommandProgress(progress)) return null;
  return <span className="font-mono">{progress.lastLine}</span>;
}

/** A task's count beside its label, for a line several tasks share. */
export function CommandProgressCount({ target }: { readonly target: CommandProgressTarget }) {
  const locale = useLocale();
  const progress = useCommandProgress(target)?.progress;
  const text = progress && commandProgressCount(progress, locale);
  return text === undefined ? null : <span className="tabular-nums"> {text}</span>;
}
