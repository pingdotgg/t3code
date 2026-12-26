/** What gives way, and how far, when the status capsule and the jump pill share the row. */

export type DockFitQuietItem = "device" | "browser" | "agents" | "queue";

export interface DockFitInput {
  /** Width for the capsule, the gap and the pill together. */
  readonly room: number;
  /** The pill without its counter. */
  readonly pillWidth: number;
  readonly counterWidth: number;
  /** All widths are natural segment widths: text plus padding, icon and divider. */
  readonly status: {
    readonly kind: "goal" | "connection" | "child-input" | "stop-unresponsive" | "other";
    readonly width: number;
  } | null;
  readonly extensionWidth: number | null;
  /** `forceStop` marks the one action that may never move behind the menu. */
  readonly actions: ReadonlyArray<{
    readonly width: number;
    readonly tightWidth: number;
    readonly forceStop: boolean;
  }>;
  readonly quiet: ReadonlyArray<{ readonly id: DockFitQuietItem; readonly width: number }>;
}

export interface DockFit {
  readonly counter: boolean;
  /** Quiet items drop their words for an icon and a count. */
  readonly quiet: boolean;
  /** Last resort: smaller gap and action padding. */
  readonly tight: boolean;
  readonly gap: number;
  /** "menu": moved behind "+N". */
  readonly status: "text" | "icon" | "menu";
  readonly statusWidth: number;
  readonly extensionWidth: number;
  readonly menu: ReadonlySet<DockFitMenuItem>;
  /** Set only when even the tightest row is too wide: Force stop's words then end in "…". */
  readonly forceStopMaxWidth: number | null;
}

type DockFitMenuItem = "status" | "extension" | "actions" | DockFitQuietItem;

/** An `h-11 w-11` icon segment at the app's 14px rem. */
export const DOCK_FIT_ICON_WIDTH = 38.5;

// Each step keeps what the one before it gave up.
const STEPS = [
  {},
  { quiet: true },
  { quiet: true, noCounter: true },
  { quiet: true, noCounter: true, truncate: true },
  { quiet: true, noCounter: true, truncate: true, overflow: true },
  { quiet: true, noCounter: true, overflow: true, icon: true },
  { quiet: true, noCounter: true, overflow: true, icon: true, tight: true },
] as const;

function planStep(
  input: DockFitInput,
  step: {
    readonly quiet?: boolean;
    readonly noCounter?: boolean;
    readonly truncate?: boolean;
    readonly overflow?: boolean;
    readonly icon?: boolean;
    readonly tight?: boolean;
  },
) {
  const menu = new Set<DockFitMenuItem>();
  const gap = step.tight ? 8 : 16;
  const forceStop = input.actions.find((action) => action.forceStop);
  let fixed = 0;

  let status: DockFit["status"] = "text";
  let statusWidth = 0;
  let statusMin = 0;
  if (input.status !== null) {
    const { kind, width } = input.status;
    if (step.icon || (step.quiet && kind === "goal")) {
      // Force stop's own words say enough; its explanation moves behind the menu.
      if (step.tight && forceStop) {
        status = "menu";
        menu.add("status");
      } else {
        status = "icon";
        fixed += DOCK_FIT_ICON_WIDTH;
      }
    } else {
      const floor = step.truncate ? 100 : kind === "goal" || kind === "connection" ? 132 : width;
      statusWidth = width;
      statusMin = Math.min(width, floor);
    }
  }

  let extensionWidth = 0;
  let extensionMin = 0;
  if (input.extensionWidth !== null) {
    if (step.overflow) menu.add("extension");
    else {
      extensionWidth = input.extensionWidth;
      extensionMin = Math.min(input.extensionWidth, 72);
    }
  }

  for (const action of input.actions) {
    if (step.tight && !action.forceStop) menu.add("actions");
    else fixed += step.tight ? action.tightWidth : action.width;
  }

  // A lone icon is no wider than the menu button that would replace it.
  const overflowQuiet = step.overflow && (input.quiet.length > 1 || menu.size > 0);
  for (const item of input.quiet) {
    if (overflowQuiet) menu.add(item.id);
    else fixed += step.quiet ? DOCK_FIT_ICON_WIDTH : item.width;
  }
  if (menu.size > 0) fixed += DOCK_FIT_ICON_WIDTH;

  const room =
    input.room - gap - input.pillWidth - (step.noCounter ? 0 : input.counterWidth) - fixed;
  const over = Math.max(0, statusWidth + extensionWidth - room);
  const statusCut = Math.min(over, statusWidth - statusMin);
  const extensionCut = Math.min(over - statusCut, extensionWidth - extensionMin);
  return {
    fits: statusMin + extensionMin <= room,
    plan: {
      counter: !step.noCounter,
      quiet: step.quiet === true,
      tight: step.tight === true,
      gap,
      status,
      statusWidth: statusWidth - statusCut,
      extensionWidth: extensionWidth - extensionCut,
      menu,
      forceStopMaxWidth:
        step.tight && forceStop && room < 0 ? Math.max(44, forceStop.tightWidth + room) : null,
    } satisfies DockFit,
  };
}

/** The first step that fits, or the last one when none does. */
export function planDockFit(input: DockFitInput): DockFit {
  for (const step of STEPS) {
    const result = planStep(input, step);
    if (result.fits) return result.plan;
  }
  return planStep(input, STEPS[STEPS.length - 1]!).plan;
}
