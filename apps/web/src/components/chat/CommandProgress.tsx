import type { CommandProgressView } from "@t3tools/client-runtime/state/command-output";
import type {
  EnvironmentId,
  OrchestrationV2CommandProgress,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react";

import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/** Awaited work that printed and then went this quiet gets a hint; waits that never print do not. */
const STALL_AFTER_MS = 2 * 60_000;

/** Recognizers named after the tool whose output they read, as the tool spells its name. */
const SOURCE_NAMES = new Map([
  ...[
    "docker",
    "pytest",
    "tqdm",
    "curl",
    "wget",
    "rsync",
    "ffmpeg",
    "git",
    "cargo",
    "pip",
    "pnpm",
    "ninja",
    "gradle",
    "kubectl",
    "terraform",
    "rclone",
    "restic",
    "yt-dlp",
    "ollama",
    "dd",
    "apt",
  ].map((id) => [id, id] as const),
  ["cmake", "CMake"],
  ["playwright", "Playwright"],
  ["aws", "AWS CLI"],
  ["handbrake", "HandBrake"],
]);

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

function clockText(seconds: number): string {
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** A count with no total to measure it against, such as an upload whose size is unknown. */
function isOpenCount(progress: OrchestrationV2CommandProgress): boolean {
  return (
    progress.fraction === undefined &&
    progress.current !== undefined &&
    progress.unit !== undefined &&
    progress.unit !== "steps"
  );
}

// Round away float noise first (0.29 * 100 is 28.999…), then floor so 99.6% never reads 100%.
function percentText(fraction: number): string {
  return `${Math.floor(Math.round(fraction * 1000) / 10)}%`;
}

type Gt = ReturnType<typeof useGT>;

/** A built-in recognizer's count so far, its noun's form chosen by `count`. */
function openNounCount(gt: Gt, noun: string, count: number, current: string): string | undefined {
  switch (noun) {
    case "objects":
      return gt`${plural({ count }, { one: part`${{ current }} object so far`, other: part`${{ current }} objects so far` })}`;
    case "deltas":
      return gt`${plural({ count }, { one: part`${{ current }} delta so far`, other: part`${{ current }} deltas so far` })}`;
    case "files":
      return gt`${plural({ count }, { one: part`${{ current }} file so far`, other: part`${{ current }} files so far` })}`;
    case "packages":
      return gt`${plural({ count }, { one: part`${{ current }} package so far`, other: part`${{ current }} packages so far` })}`;
    case "replicas":
      return gt`${plural({ count }, { one: part`${{ current }} replica so far`, other: part`${{ current }} replicas so far` })}`;
    case "resources":
      return gt`${plural({ count }, { one: part`${{ current }} resource so far`, other: part`${{ current }} resources so far` })}`;
    case "layers":
      return gt`${plural({ count }, { one: part`${{ current }} layer so far`, other: part`${{ current }} layers so far` })}`;
    default:
      return undefined;
  }
}

/** A built-in recognizer's count against its total, its noun's form chosen by the total. */
function totalNounCount(
  gt: Gt,
  noun: string,
  count: number,
  current: string,
  total: string,
): string | undefined {
  switch (noun) {
    case "objects":
      return gt`${plural({ count }, { one: part`${{ current }} / ${{ total }} object`, other: part`${{ current }} / ${{ total }} objects` })}`;
    case "deltas":
      return gt`${plural({ count }, { one: part`${{ current }} / ${{ total }} delta`, other: part`${{ current }} / ${{ total }} deltas` })}`;
    case "files":
      return gt`${plural({ count }, { one: part`${{ current }} / ${{ total }} file`, other: part`${{ current }} / ${{ total }} files` })}`;
    case "packages":
      return gt`${plural({ count }, { one: part`${{ current }} / ${{ total }} package`, other: part`${{ current }} / ${{ total }} packages` })}`;
    case "replicas":
      return gt`${plural({ count }, { one: part`${{ current }} / ${{ total }} replica`, other: part`${{ current }} / ${{ total }} replicas` })}`;
    case "resources":
      return gt`${plural({ count }, { one: part`${{ current }} / ${{ total }} resource`, other: part`${{ current }} / ${{ total }} resources` })}`;
    case "layers":
      return gt`${plural({ count }, { one: part`${{ current }} / ${{ total }} layer`, other: part`${{ current }} / ${{ total }} layers` })}`;
    case "tests":
      return gt`${plural({ count }, { one: part`${{ current }} / ${{ total }} test`, other: part`${{ current }} / ${{ total }} tests` })}`;
    default:
      return undefined;
  }
}

function useProgressMeta(progress: OrchestrationV2CommandProgress) {
  const gt = useGT();
  const number = new Intl.NumberFormat(useLocale());
  const { fraction, current, total, unit, phase, noun } = progress;
  // An agent's hint names its noun in its own words, even one a recognizer also uses.
  const builtIn = progress.recognizer !== "hint";
  const percent = fraction === undefined ? undefined : percentText(fraction);
  if (current !== undefined && isOpenCount(progress)) {
    const done =
      unit === "bytes"
        ? formatBytes(current)
        : unit === "seconds"
          ? clockText(current)
          : number.format(current);
    if (noun && unit === "items") {
      return (
        (builtIn ? openNounCount(gt, noun, current, done) : undefined) ??
        gt`${{ current: done }} ${{ noun }} so far`
      );
    }
    return gt`${{ current: done }} so far`;
  }
  if (current === undefined || total === undefined) return percent;
  switch (unit) {
    case "bytes":
      return gt`${{ percent }} · ${{ current: formatBytes(current) }} of ${{ total: formatBytes(total) }}`;
    case "seconds":
      return gt`${{ percent }} · ${{ current: clockText(current) }} of ${{ total: clockText(total) }}`;
    case "steps":
      return phase
        ? gt`step ${{ current }} / ${{ total }} · ${{ phase }}`
        : gt`step ${{ current }} / ${{ total }}`;
    default:
      if (!noun) return `${number.format(current)} / ${number.format(total)}`;
      return (
        (builtIn
          ? totalNounCount(gt, noun, total, number.format(current), number.format(total))
          : undefined) ??
        gt`${{ current: number.format(current) }} / ${{ total: number.format(total) }} ${{ noun }}`
      );
  }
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
  const percent = Math.round(fraction * 1000) / 10;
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
      ref={tickTextContent((nowMs) => {
        const quiet = nowMs - lastOutputAt;
        return quiet < STALL_AFTER_MS
          ? ""
          : resolve(msg`No output for ${{ minutes: Math.floor(quiet / 60_000) }} min`);
      }, true)}
    />
  );
}

function TimeLeft({ etaAt }: { readonly etaAt: number }) {
  const resolve = useMessages();
  return (
    <span
      className="shrink-0 tabular-nums empty:hidden"
      ref={tickTextContent((nowMs) => {
        const seconds = Math.round((etaAt - nowMs) / 1000);
        if (seconds <= 0) return "";
        return seconds < 60
          ? resolve(msg`~${{ seconds }}s left`)
          : resolve(msg`~${{ minutes: Math.round(seconds / 60) }} min left`);
      }, true)}
    />
  );
}

function useRateText({ rate, unit }: OrchestrationV2CommandProgress) {
  const gt = useGT();
  const locale = useLocale();
  if (rate === undefined || rate < 0) return undefined;
  const digits = new Intl.NumberFormat(locale, { maximumFractionDigits: rate < 10 ? 1 : 0 });
  switch (unit) {
    case "bytes":
      return gt`${{ rate: formatBytes(rate) }}/s`;
    case "seconds":
      // Media time per second, as ffmpeg's own speed=1.5x.
      return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(rate)}×`;
    default:
      return gt`${{ rate: digits.format(rate) }}/s`;
  }
}

function ProgressMeta(props: {
  readonly progress: OrchestrationV2CommandProgress;
  readonly etaAt: number | undefined;
}) {
  const gt = useGT();
  const meta = useProgressMeta(props.progress);
  const rate = useRateText(props.progress);
  const failed = props.progress.counts?.failed;
  return (
    <>
      {meta ? <span className="min-w-0 truncate tabular-nums">{meta}</span> : null}
      {rate ? <span className="shrink-0 tabular-nums">{rate}</span> : null}
      {failed ? (
        <span className="shrink-0 text-destructive-foreground">{gt`${{ failed }} failed`}</span>
      ) : null}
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
  const view = useCommandProgress(props.target);
  const progress = view?.progress;
  const fraction = progress?.fraction;
  const lastOutputAt = view?.lastOutputAt;
  const stall = props.awaited && lastOutputAt !== undefined;
  if (!progress || (fraction === undefined && !isOpenCount(progress))) {
    // Hidden while empty, so a quiet row keeps no padding until the hint shows.
    return stall ? (
      <StallHint lastOutputAt={lastOutputAt} className={cn("block text-xs", props.className)} />
    ) : null;
  }
  const label = gt`Command progress`;
  const source =
    progress.recognizer === undefined ? undefined : SOURCE_NAMES.get(progress.recognizer);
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
          <span className="ms-auto shrink-0 text-muted-foreground/60">{gt`from ${{ source }} output`}</span>
        ) : null}
      </div>
    </div>
  );
}

/** The command's last output line, for a row that has no count to show. */
export function CommandLastLine({ target }: { readonly target: CommandProgressTarget }) {
  const progress = useCommandProgress(target)?.progress;
  if (!progress?.lastLine || progress.fraction !== undefined || isOpenCount(progress)) return null;
  return <span className="font-mono">{progress.lastLine}</span>;
}

/** A task's count beside its label, for a line several tasks share. */
export function CommandProgressCount({ target }: { readonly target: CommandProgressTarget }) {
  const number = new Intl.NumberFormat(useLocale());
  const progress = useCommandProgress(target)?.progress;
  if (progress === undefined) return null;
  const { fraction, current, total, unit } = progress;
  const text =
    current !== undefined && total !== undefined && (unit === "items" || unit === "steps")
      ? `${number.format(current)}/${number.format(total)}`
      : fraction !== undefined
        ? percentText(fraction)
        : current !== undefined && unit === "bytes"
          ? formatBytes(current)
          : current !== undefined && unit === "items"
            ? number.format(current)
            : undefined;
  return text === undefined ? null : <span className="tabular-nums"> {text}</span>;
}
