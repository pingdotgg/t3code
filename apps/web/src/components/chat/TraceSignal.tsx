import type { WorkEntryIconName } from "@t3tools/client-runtime/work-log/entry-icon";
import type { FinishedStepMarks } from "@t3tools/contracts/settings";
import {
  AppWindowIcon,
  ArrowRightIcon,
  BotIcon,
  BrainIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleMinusIcon,
  ClockIcon,
  Code2Icon,
  EyeIcon,
  FoldVerticalIcon,
  GitForkIcon,
  GlobeIcon,
  HammerIcon,
  LinkIcon,
  ListTodoIcon,
  ListTreeIcon,
  MessageCircleIcon,
  MessageCircleQuestionIcon,
  MonitorIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SmartphoneIcon,
  SquarePenIcon,
  TargetIcon,
  TerminalIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { T3Wordmark } from "../T3Wordmark";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import {
  busyLight,
  TRACE_PULSE_MS,
  TRACE_PULSE_STEP_MS,
  tracePulseKeyframes,
  tracePulseLevel,
  type TracePattern,
} from "./TraceSignal.logic";

export const failedToolIconClassName = "text-tool-error-icon";

/** What each pattern becomes at rest when finished steps are set to icons. */
const restIcons: Record<TracePattern, LucideIcon> = {
  think: BrainIcon,
  look: SearchIcon,
  work: WrenchIcon,
  command: TerminalIcon,
  group: ListTreeIcon,
  stop: CircleMinusIcon,
  resume: PlayIcon,
  done: CheckIcon,
  fail: XIcon,
  ask: MessageCircleQuestionIcon,
  goal: TargetIcon,
  fork: GitForkIcon,
  merge: PullRequestGlyph.merged,
  fresh: PlusIcon,
  move: ArrowRightIcon,
  compact: FoldVerticalIcon,
  link: LinkIcon,
  wait: ClockIcon,
};

const toolIcons: Record<WorkEntryIconName, ComponentType<SVGProps<SVGSVGElement>>> = {
  bot: BotIcon,
  brain: BrainIcon,
  browser: AppWindowIcon,
  check: CheckIcon,
  "list-todo": ListTodoIcon,
  "circle-alert": CircleAlertIcon,
  computer: MonitorIcon,
  code: Code2Icon,
  device: SmartphoneIcon,
  eye: EyeIcon,
  globe: GlobeIcon,
  hammer: HammerIcon,
  "message-circle": MessageCircleIcon,
  play: PlayIcon,
  search: SearchIcon,
  "square-pen": SquarePenIcon,
  terminal: TerminalIcon,
  "pull-request": PullRequestGlyph.pullRequest,
  "t3-code": T3Wordmark,
  wrench: WrenchIcon,
  x: XIcon,
  zap: ZapIcon,
};

// `live` is each cell's phase in a cycle, in reading order; null leaves a quiet cell.
// `rest` marks the cells that stay once the work is done. The others disappear: a faint grid
// belongs to running work only.
const patterns: Record<
  Exclude<TracePattern, "command"> | "busy",
  { live: ReadonlyArray<number | null>; rest: ReadonlyArray<0 | 1> }
> = {
  think: { live: [0, 1, 2, 7, null, 3, 6, 5, 4], rest: [1, 0, 1, 0, 1, 0, 1, 0, 1] },
  look: { live: [0, 3, 6, 0, 3, 6, 0, 3, 6], rest: [0, 1, 0, 0, 1, 0, 0, 1, 0] },
  work: { live: [6, 6, 6, 3, 3, 3, 0, 0, 0], rest: [0, 1, 0, 1, 1, 1, 0, 1, 0] },
  group: { live: [], rest: [1, 0, 0, 1, 1, 0, 1, 1, 1] },
  // Two pause bars.
  stop: { live: [], rest: [1, 0, 1, 1, 0, 1, 1, 0, 1] },
  // A play triangle, the answer to the pause bars.
  resume: { live: [], rest: [1, 1, 0, 1, 1, 1, 1, 1, 0] },
  // A check mark.
  done: { live: [], rest: [0, 0, 1, 1, 0, 1, 0, 1, 0] },
  // A cross.
  fail: { live: [], rest: [1, 0, 1, 0, 1, 0, 1, 0, 1] },
  // A question mark.
  ask: { live: [], rest: [1, 1, 0, 0, 1, 1, 0, 1, 0] },
  goal: { live: [], rest: [0, 1, 0, 1, 0, 1, 0, 1, 0] },
  // One line splitting in two, and two joining.
  fork: { live: [], rest: [1, 0, 1, 0, 1, 0, 0, 1, 0] },
  merge: { live: [], rest: [0, 1, 0, 0, 1, 0, 1, 0, 1] },
  fresh: { live: [], rest: [1, 1, 1, 1, 0, 1, 1, 1, 1] },
  // An arrow head.
  move: { live: [], rest: [0, 1, 0, 0, 0, 1, 0, 1, 0] },
  // The waiting ripple, settling into a diamond.
  compact: { live: [5, 3, 5, 3, 0, 3, 5, 3, 5], rest: [0, 1, 0, 1, 0, 1, 0, 1, 0] },
  link: { live: [], rest: [0, 0, 1, 0, 1, 0, 1, 0, 0] },
  // Its light comes from busyLight; this is how it stands without motion.
  busy: { live: [], rest: [0, 1, 0, 1, 1, 1, 0, 1, 0] },
  wait: { live: [5, 3, 5, 3, 0, 3, 5, 3, 5], rest: [0, 0, 0, 0, 1, 0, 0, 0, 0] },
};

const cells = Array.from({ length: 9 }, (_, i) => ({
  x: 2.25 + (i % 3) * 4.25,
  y: 2.25 + Math.floor(i / 3) * 4.25,
}));

type LivePattern = Exclude<TracePattern, "command"> | "busy";

// Per rendered child: the command mark is its prompt path, then the cursor that pulses.
function livePhases(pattern: string): ReadonlyArray<number | null> {
  return pattern === "command" ? [null, 0] : (patterns[pattern as LivePattern]?.live ?? []);
}

function liveLevels(pattern: string, timeMs: number): number[] {
  if (pattern === "command") return [0.85, tracePulseLevel(0, timeMs)];
  return cells.map((_, index) => {
    const phase = livePhases(pattern)[index] ?? null;
    return phase === null ? 0.2 : tracePulseLevel(phase, timeMs);
  });
}

function restLevels(pattern: string): number[] {
  if (pattern === "command") return [0.85, 0.85];
  return cells.map((_, index) => (patterns[pattern as LivePattern]?.rest[index] ? 0.9 : 0));
}

function timelineNow(element: Element): number {
  const time = element.ownerDocument.timeline.currentTime;
  return typeof time === "number" ? time : performance.now();
}

// Light moves only while the mark is on screen, its page is shown and motion is allowed, the
// same rule observeVisibleAnimation applies to CSS loops. Checked live, so a preference change
// stops or starts running marks at once.
const MOTION_OFF = "(prefers-reduced-motion: reduce), (forced-colors: active)";

interface Motion {
  readonly svg: SVGSVGElement;
  readonly play: () => Animation[];
  running: Animation[] | null;
  intersecting: boolean;
}

const motions = new Map<Element, Motion>();
const watchedDocuments = new Map<Document, number>();
let observer: IntersectionObserver | null = null;
let motionOff: MediaQueryList | null = null;

function syncMotion(motion: Motion) {
  const run =
    motion.intersecting &&
    motion.svg.ownerDocument.visibilityState === "visible" &&
    !motionOff?.matches;
  if (run === (motion.running !== null)) return;
  if (run) {
    motion.running = motion.play();
    return;
  }
  for (const animation of motion.running ?? []) animation.cancel();
  motion.running = null;
}

function syncMotions() {
  for (const motion of motions.values()) syncMotion(motion);
}

/** Returns a release that reports whether the light was moving when it stopped. */
function animateWhileVisible(svg: SVGSVGElement, play: () => Animation[]): () => boolean {
  if (typeof IntersectionObserver === "undefined") return () => false;
  if (observer === null) {
    motionOff = matchMedia(MOTION_OFF);
    motionOff.addEventListener("change", syncMotions);
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const motion = motions.get(entry.target);
        if (!motion) continue;
        motion.intersecting = entry.isIntersecting;
        syncMotion(motion);
      }
    });
  }
  const ownerDocument = svg.ownerDocument;
  const count = watchedDocuments.get(ownerDocument) ?? 0;
  if (count === 0) ownerDocument.addEventListener("visibilitychange", syncMotions);
  watchedDocuments.set(ownerDocument, count + 1);
  const motion: Motion = { svg, play, running: null, intersecting: false };
  motions.set(svg, motion);
  observer.observe(svg);

  return () => {
    const wasRunning = motion.running !== null;
    for (const animation of motion.running ?? []) animation.cancel();
    motion.running = null;
    motions.delete(svg);
    observer?.unobserve(svg);
    const remaining = (watchedDocuments.get(ownerDocument) ?? 1) - 1;
    if (remaining > 0) watchedDocuments.set(ownerDocument, remaining);
    else {
      watchedDocuments.delete(ownerDocument);
      ownerDocument.removeEventListener("visibilitychange", syncMotions);
    }
    if (motions.size === 0) {
      observer?.disconnect();
      observer = null;
      motionOff?.removeEventListener("change", syncMotions);
      motionOff = null;
    }
    return wasRunning;
  };
}

// A finished row usually replaces its live row in the same commit, so its cells start from the
// light the live row last showed. Pulses share one clock, so that light is the same for every
// live mark of a pattern and needs no reading back from the page.
const handoffs = new Map<string, number>();

function trackLive(svg: SVGSVGElement | null) {
  if (!svg) return;
  const pattern = svg.dataset.traceSignal ?? "";
  const phases = livePhases(pattern);
  const release = animateWhileVisible(svg, () =>
    Array.from(svg.children).flatMap((cell, index) => {
      const phase = phases[index] ?? null;
      if (phase === null) return [];
      const animation = cell.animate(tracePulseKeyframes, {
        duration: TRACE_PULSE_MS,
        delay: phase * TRACE_PULSE_STEP_MS - TRACE_PULSE_MS,
        iterations: Infinity,
      });
      animation.startTime = 0;
      return [animation];
    }),
  );
  return () => {
    if (release()) handoffs.set(pattern, performance.now());
  };
}

function settle(svg: SVGSVGElement | null) {
  if (!svg) return;
  const pattern = svg.dataset.traceSignal ?? "";
  const handedOffAt = handoffs.get(pattern);
  if (handedOffAt === undefined) return;
  if (performance.now() - handedOffAt > 100) {
    handoffs.delete(pattern);
    return;
  }
  if (matchMedia(MOTION_OFF).matches) return;
  const from = liveLevels(pattern, timelineNow(svg));
  const to = restLevels(pattern);
  for (const [index, cell] of Array.from(svg.children).entries()) {
    cell.animate(
      { opacity: [from[index] ?? to[index] ?? 0, to[index] ?? 0] },
      { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }
}

let busy: ReturnType<typeof busyLight> | null = null;

/** Many moves in one long loop, so a long wait does not repeat the same one. */
function playBusy(svg: SVGSVGElement | null) {
  if (!svg) return;
  const release = animateWhileVisible(svg, () => {
    const { durationMs, levels } = (busy ??= busyLight());
    return Array.from(svg.children, (cell, index) => {
      const animation = cell.animate(
        { opacity: levels[index]! },
        { duration: durationMs, iterations: Infinity },
      );
      // Every grid shares one clock, so replacing the pill or pausing it does not restart its light.
      animation.startTime = 0;
      return animation;
    });
  });
  return () => {
    release();
  };
}

/**
 * The one mark for agent activity: light moves through a grid while live, then settles into a small
 * shape. Finished steps can show icons instead, which is a setting.
 */
export function TraceSignal({
  pattern,
  icon,
  finishedAs,
  live = false,
  className,
}: {
  pattern: TracePattern | "busy";
  /** The tool's own icon, for finished steps shown as icons. */
  icon?: WorkEntryIconName | undefined;
  /** Overrides the setting, to preview a choice. */
  finishedAs?: FinishedStepMarks;
  live?: boolean;
  className?: string | undefined;
}) {
  const chosen = useClientSettings((settings) => settings.finishedStepMarks);
  if (!live && pattern !== "busy" && (finishedAs ?? chosen) === "icons") {
    const Icon = icon === undefined ? restIcons[pattern] : toolIcons[icon];
    return (
      <Icon
        aria-hidden="true"
        className={cn("block size-4 shrink-0 text-muted-foreground", className)}
        data-trace-signal={pattern}
      />
    );
  }
  return (
    <svg
      // A new pattern or state is a new mark, so its light starts or settles with the right cells.
      key={`${pattern}-${live ? "live" : "rest"}`}
      ref={pattern === "busy" ? playBusy : live ? trackLive : settle}
      aria-hidden="true"
      viewBox="0 0 16 16"
      className={cn(
        "block size-4 shrink-0",
        live ? "text-foreground" : "text-muted-foreground",
        className,
      )}
      data-trace-signal={pattern}
      data-trace-live={live || undefined}
      fill="currentColor"
    >
      {pattern === "command" ? (
        <>
          <path opacity="0.85" d="M2 3h2v2H2zM4 5h2v2H4zM6 7h2v2H6zM4 9h2v2H4zM2 11h2v2H2z" />
          <rect x="9" y="11" width="5" height="2" opacity="0.85" />
        </>
      ) : (
        cells.map(({ x, y }, index) => {
          const { live: phases, rest } = patterns[pattern];
          const phase = phases[index] ?? null;
          const running = live || pattern === "busy";
          const lit = live && pattern !== "busy" ? phase === 0 : rest[index];
          return (
            <rect
              key={`${x}-${y}`}
              x={x}
              y={y}
              width="3"
              height="3"
              rx="0.8"
              opacity={lit ? 0.9 : running ? 0.2 : 0}
            />
          );
        })
      )}
    </svg>
  );
}
