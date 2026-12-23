import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2CommandProgress,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg, part, plural, type M } from "gt-i18n";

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

/** The command whose output a background task's row reads, or null for a row without one. */
export function backgroundTaskCommand(
  task: OrchestrationV2PendingBackgroundTask | undefined,
  item: Pick<OrchestrationV2TurnItem, "type" | "threadId" | "id"> | undefined,
  threadId: ThreadId,
): { readonly threadId: ThreadId; readonly itemId: TurnItemId } | null {
  if (item?.type === "command_execution") {
    return { threadId: task?.sourceThreadId ?? item.threadId, itemId: item.id };
  }
  // The roster names the item too, for a shell a child thread started outside this projection.
  return task?.kind === "command" && task.itemId !== undefined
    ? { threadId: task.sourceThreadId ?? threadId, itemId: task.itemId }
    : null;
}

/** Whether long silence is worth a hint: a wait on the user, such as a device login, is quiet by design. */
export function backgroundTaskMayStall(
  task: OrchestrationV2PendingBackgroundTask | undefined,
): boolean {
  return task?.awaited === true && task.needsUserAction !== true;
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

/** Whether there is a bar or a count to show, rather than only the last output line. */
export function hasCommandProgress(progress: OrchestrationV2CommandProgress): boolean {
  return progress.fraction !== undefined || isOpenCount(progress);
}

/** 0..100 with one decimal, for a bar's width. */
export function commandProgressPercent(fraction: number): number {
  return Math.round(fraction * 1000) / 10;
}

// Round away float noise first (0.29 * 100 is 28.999…), then floor so 99.6% never reads 100%.
function percentText(fraction: number): string {
  return `${Math.floor(Math.round(fraction * 1000) / 10)}%`;
}

/** A built-in recognizer's count so far, its noun's form chosen by `count`. */
function openNounCount(
  resolve: M,
  noun: string,
  count: number,
  current: string,
): string | undefined {
  switch (noun) {
    case "objects":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} object so far`, other: part`${{ current }} objects so far` })}`,
      );
    case "deltas":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} delta so far`, other: part`${{ current }} deltas so far` })}`,
      );
    case "files":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} file so far`, other: part`${{ current }} files so far` })}`,
      );
    case "packages":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} package so far`, other: part`${{ current }} packages so far` })}`,
      );
    case "replicas":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} replica so far`, other: part`${{ current }} replicas so far` })}`,
      );
    case "resources":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} resource so far`, other: part`${{ current }} resources so far` })}`,
      );
    case "layers":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} layer so far`, other: part`${{ current }} layers so far` })}`,
      );
    default:
      return undefined;
  }
}

/** A built-in recognizer's count against its total, its noun's form chosen by the total. */
function totalNounCount(
  resolve: M,
  noun: string,
  count: number,
  current: string,
  total: string,
): string | undefined {
  switch (noun) {
    case "objects":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} / ${{ total }} object`, other: part`${{ current }} / ${{ total }} objects` })}`,
      );
    case "deltas":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} / ${{ total }} delta`, other: part`${{ current }} / ${{ total }} deltas` })}`,
      );
    case "files":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} / ${{ total }} file`, other: part`${{ current }} / ${{ total }} files` })}`,
      );
    case "packages":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} / ${{ total }} package`, other: part`${{ current }} / ${{ total }} packages` })}`,
      );
    case "replicas":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} / ${{ total }} replica`, other: part`${{ current }} / ${{ total }} replicas` })}`,
      );
    case "resources":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} / ${{ total }} resource`, other: part`${{ current }} / ${{ total }} resources` })}`,
      );
    case "layers":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} / ${{ total }} layer`, other: part`${{ current }} / ${{ total }} layers` })}`,
      );
    case "tests":
      return resolve(
        msg`${plural({ count }, { one: part`${{ current }} / ${{ total }} test`, other: part`${{ current }} / ${{ total }} tests` })}`,
      );
    default:
      return undefined;
  }
}

/** `27% · 83 MB of 300 MB`, `90 / 120 tests`, or `712 MB so far` with no total. */
export function commandProgressMeta(
  progress: OrchestrationV2CommandProgress,
  resolve: M,
  locale: string | undefined,
): string | undefined {
  const number = new Intl.NumberFormat(locale);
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
        (builtIn ? openNounCount(resolve, noun, current, done) : undefined) ??
        resolve(msg`${{ current: done }} ${{ noun }} so far`)
      );
    }
    return resolve(msg`${{ current: done }} so far`);
  }
  if (current === undefined || total === undefined) return percent;
  switch (unit) {
    case "bytes":
      return resolve(
        msg`${{ percent }} · ${{ current: formatBytes(current) }} of ${{ total: formatBytes(total) }}`,
      );
    case "seconds":
      return resolve(
        msg`${{ percent }} · ${{ current: clockText(current) }} of ${{ total: clockText(total) }}`,
      );
    case "steps":
      return phase
        ? resolve(msg`step ${{ current }} / ${{ total }} · ${{ phase }}`)
        : resolve(msg`step ${{ current }} / ${{ total }}`);
    default:
      if (!noun) return `${number.format(current)} / ${number.format(total)}`;
      return (
        (builtIn
          ? totalNounCount(resolve, noun, total, number.format(current), number.format(total))
          : undefined) ??
        resolve(
          msg`${{ current: number.format(current) }} / ${{ total: number.format(total) }} ${{ noun }}`,
        )
      );
  }
}

export function commandProgressRate(
  { rate, unit }: OrchestrationV2CommandProgress,
  resolve: M,
  locale: string | undefined,
): string | undefined {
  if (rate === undefined || rate < 0) return undefined;
  switch (unit) {
    case "bytes":
      return resolve(msg`${{ rate: formatBytes(rate) }}/s`);
    case "seconds":
      // Media time per second, as ffmpeg's own speed=1.5x.
      return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(rate)}×`;
    default: {
      const digits = new Intl.NumberFormat(locale, { maximumFractionDigits: rate < 10 ? 1 : 0 });
      return resolve(msg`${{ rate: digits.format(rate) }}/s`);
    }
  }
}

export function commandProgressFailed(
  progress: OrchestrationV2CommandProgress,
  resolve: M,
): string | undefined {
  const failed = progress.counts?.failed;
  return failed ? resolve(msg`${{ failed }} failed`) : undefined;
}

/** `from curl output`, for a recognizer named after a tool. */
export function commandProgressSource(
  progress: OrchestrationV2CommandProgress,
  resolve: M,
): string | undefined {
  const source =
    progress.recognizer === undefined ? undefined : SOURCE_NAMES.get(progress.recognizer);
  return source === undefined ? undefined : resolve(msg`from ${{ source }} output`);
}

/** The shortest count, for a line several tasks share. */
export function commandProgressCount(
  { fraction, current, total, unit }: OrchestrationV2CommandProgress,
  locale: string | undefined,
): string | undefined {
  const number = new Intl.NumberFormat(locale);
  if (current !== undefined && total !== undefined && (unit === "items" || unit === "steps")) {
    return `${number.format(current)}/${number.format(total)}`;
  }
  if (fraction !== undefined) return percentText(fraction);
  if (current === undefined) return undefined;
  if (unit === "bytes") return formatBytes(current);
  return unit === "items" ? number.format(current) : undefined;
}

/** Empty once the estimate has passed. */
export function commandTimeLeft(etaAt: number, nowMs: number, resolve: M): string {
  const seconds = Math.round((etaAt - nowMs) / 1000);
  if (seconds <= 0) return "";
  return seconds < 60
    ? resolve(msg`~${{ seconds }}s left`)
    : resolve(msg`~${{ minutes: Math.round(seconds / 60) }} min left`);
}

/** Empty until the command has been quiet for long. */
export function commandQuietHint(lastOutputAt: number, nowMs: number, resolve: M): string {
  const quiet = nowMs - lastOutputAt;
  return quiet < STALL_AFTER_MS
    ? ""
    : resolve(msg`No output for ${{ minutes: Math.floor(quiet / 60_000) }} min`);
}
