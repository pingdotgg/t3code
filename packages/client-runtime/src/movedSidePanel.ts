import type { ScopedThreadRef } from "@t3tools/contracts";

interface SidePanelTarget {
  readonly type: "thread" | "linkedThread" | "device" | "localPreview";
  readonly environmentId: string;
  readonly threadId?: string;
}

/** What a mobile thread screen shows beside the chat. `target` is set only while it is shown. */
export interface SidePanel<Mode extends string, Target> {
  readonly mode: Mode | null;
  readonly target: Target | null;
}

function movedTarget<Target extends SidePanelTarget>(
  target: Target | null,
  to: ScopedThreadRef,
): Target | null {
  if (target?.type === "linkedThread") return target;
  if (target?.type !== "localPreview") return null;
  return {
    ...target,
    environmentId: to.environmentId,
    ...(target.threadId === undefined ? {} : { threadId: to.threadId }),
  };
}

/**
 * The side panel as it continues when its thread moves to another machine. The terminals, devices,
 * streamed browsers and child threads of the machine left behind do not; a localhost page opens the
 * same address there.
 */
export function movedSidePanel<Mode extends string, Target extends SidePanelTarget>(
  panel: SidePanel<Mode, Target>,
  to: ScopedThreadRef,
): SidePanel<Mode, Target> {
  const target = movedTarget(panel.target, to);
  const staysBehind =
    panel.mode === "terminal" ||
    panel.mode === "device" ||
    panel.mode === "browser" ||
    (panel.mode === "preview" && target === null);
  return { mode: staysBehind ? null : panel.mode, target };
}
