import { createRef, startTransition } from "react";
import { flushSync } from "react-dom";
import type { HistoryDirection } from "../../navigationHistory";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";

type Keys = readonly string[];
type Project = Pick<SidebarProjectSnapshot, "projectKey" | "isScratch" | "pinned">;
export type ProjectPreview = { keys: Keys; rows: number };
export type ProjectSwipe = NonNullable<ReturnType<ProjectSwipeSession["start"]>>;

export function sameProjectScope(a: Keys, b: Keys) {
  return a.length === b.length && a.every((key) => b.includes(key));
}

export function projectPickerOrder<T extends Project>(projects: readonly T[]) {
  const last = (project: Project) => project.isScratch === true && !project.pinned;
  return projects.some(last)
    ? projects.toSorted((a, b) => Number(last(a)) - Number(last(b)))
    : projects;
}

export function adjacentProjectScope(
  projects: readonly Project[],
  current: Keys,
  group: Keys,
  direction: HistoryDirection,
) {
  const order = projects.map((project) => project.projectKey);
  // A filter change can leave a single member selected outside the remembered group.
  const members =
    current.length === 1 && group.includes(current[0]!)
      ? []
      : order.filter((key) => group.includes(key));
  const stops: Keys[] = [[]];
  for (const key of order) {
    if (!members.includes(key)) stops.push([key]);
    else if (key === members[0]) stops.push(members);
  }
  const index = stops.findIndex((stop) => sameProjectScope(stop, current));
  return index < 0 ? undefined : stops[index + (direction === "back" ? -1 : 1)];
}

function snapshot(node: HTMLElement) {
  const range = document.createRange();
  range.selectNode(node);
  const tree = node.querySelector<HTMLElement>("[data-sidebar-thread-list]");
  if (tree) range.setEnd(tree, 0);
  const copy = range.cloneContents().firstElementChild as HTMLElement;
  if (tree) {
    // Clone the viewport, keeping the space above it without copying offscreen rows.
    const children = tree.children;
    const top = node.getBoundingClientRect().top - tree.getBoundingClientRect().top;
    let first = 0;
    let high = top > 0 ? children.length : 0;
    while (first < high) {
      const mid = (first + high) >>> 1;
      const row = children[mid] as HTMLElement;
      if (row.offsetTop + row.offsetHeight < top) first = mid + 1;
      else high = mid;
    }
    const visible = copy.querySelector<HTMLElement>("[data-sidebar-thread-list]")!;
    const start = children[first] as HTMLElement | undefined;
    if (start) visible.style.paddingTop = `${start.offsetTop}px`;
    visible.style.minHeight = `${tree.offsetHeight}px`;
    const bottom = top + node.clientHeight;
    for (let i = first; i < children.length; i++) {
      const row = children[i] as HTMLElement;
      if (row.offsetTop > bottom) break;
      visible.append(row.cloneNode(true));
    }
  }
  // SVG masks and gradients reference their definitions by ID.
  for (const child of copy.querySelectorAll("[id]")) {
    if (!(child instanceof SVGElement)) child.removeAttribute("id");
  }
  copy.classList.add("absolute", "inset-0");
  copy.inert = true;

  return copy;
}

// The layout retains the group across sidebar remounts. The handle always describes the live sidebar.
export class ProjectSwipeSession {
  readonly sidebar = createRef<{
    content: HTMLElement | null;
    projects: readonly Project[];
    keys: Keys;
    preview: (value: ProjectPreview | null) => void;
    select: (keys: Keys) => void;
    enabled: boolean;
  }>();
  private group: Keys = [];
  private pendingSettle: ((press?: PointerEvent) => void) | null = null;

  settle(press?: PointerEvent) {
    this.pendingSettle?.(press);
  }

  pick(keys: Keys) {
    this.settle();
    this.group = keys.length > 1 ? keys : [];
  }

  start(direction: HistoryDirection) {
    this.settle();
    const state = this.sidebar.current;
    const list = state?.content?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
    if (!state?.enabled || !list?.clientWidth) return null;
    const { keys: current, projects, preview } = state;
    if (current.length > 1) this.group = current;
    const next = adjacentProjectScope(projects, current, this.group, direction);
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const width = list.clientWidth;
    const top = list.scrollTop;
    const sign = direction === "forward" ? 1 : -1;
    const icon = list
      .closest("[data-app-sidebar]")
      ?.querySelector<HTMLElement>("[data-project-swipe-icon]");
    if (icon?.closest('[aria-expanded="true"]')) return null;
    const live = icon ? [list, icon] : [list];
    const focused = document.activeElement?.closest<HTMLElement>("[data-sidebar-row]");
    const focusKey = focused && list.contains(focused) ? focused.dataset.sidebarRow : undefined;
    const copies: HTMLElement[] = [];
    if (next && !reduced) {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      // Budget for the shortest thread row (h-9) and one partially visible row.
      const rows = Math.ceil(list.clientHeight / (2.25 * rem)) + 1;
      for (const node of live) copies.push(snapshot(node));
      live.forEach((node, i) => node.after(copies[i]!));
      if (top) copies[0]!.scrollTop = top;
      flushSync(() => preview({ keys: next, rows }));
      list.scrollTop = 0;
    }
    list.inert = !reduced;
    const layers = [...live, ...copies];
    const offset = (node: HTMLElement, progress: number) => {
      const start = next && live.includes(node) ? 1 : 0;
      return `${sign * (start - progress) * 100}%`;
    };
    let progress = 0;
    const animations: Animation[] = [];
    const stop = (commitSwipe: boolean, press?: PointerEvent) => {
      if (animations[0]) animations[0].onfinish = animations[0].oncancel = null;
      this.pendingSettle = null;
      // Resolve the visible row before snapping, then capture Chromium's click on its live twin.
      for (const node of layers) node.inert = false;
      const hit = !reduced && press && document.elementFromPoint(press.clientX, press.clientY);
      const side = hit && [list, copies[0]].find((node) => node?.contains(hit));
      const item =
        hit && side
          ? hit.closest<HTMLElement>("[data-sidebar-row], [data-sidebar-action-for]")
          : null;
      const action = item?.dataset.sidebarActionFor;
      const key = action ?? item?.dataset.sidebarRow;
      const button =
        hit && hit.closest("button:not([data-sidebar-row])")?.getAttribute("aria-label");
      for (const animation of animations) animation.cancel();
      for (const node of copies) node.remove();
      for (const node of live) node.style.translate = "";
      if (next && list.isConnected) {
        // A press can still choose the outgoing side during settling. Only commit once.
        const state = this.sidebar.current;
        const commit =
          (side ? side === list : commitSwipe) &&
          state?.enabled &&
          sameProjectScope(state.keys, current) &&
          next.every((k) => state.projects.some((p) => p.projectKey === k));
        if (commit && !key) {
          flushSync(() => state.select(next));
          startTransition(() => preview(null));
        } else {
          // A press must capture the final row, even when expanding the preview replaces it.
          flushSync(() => {
            if (commit) state.select(next);
            preview(null);
          });
        }
        if (!commit) list.scrollTop = top;
      }
      const rowFor = (id: string) =>
        list.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(id)}"]`);
      if (key && press?.isTrusted && !press.button) {
        const control = action
          ? list.querySelector(`[data-sidebar-action-for="${CSS.escape(action)}"]`)
          : button
            ? rowFor(key)?.querySelector(`button[aria-label="${CSS.escape(button)}"]`)
            : rowFor(key);
        control?.setPointerCapture(press.pointerId);
      } else if (!press && focusKey && document.activeElement === document.body)
        rowFor(focusKey)?.focus({ preventScroll: true });
    };
    return {
      move(distance: number) {
        if (reduced) return;
        progress = next ? Math.min(distance / width, 1) : (0.06 * distance) / (distance + 70);
        for (const node of layers) node.style.translate = offset(node, progress);
      },
      cancel: () => stop(false),
      finish: (armed: boolean, press?: PointerEvent) => {
        const end = armed && next ? 1 : 0;
        if (press || reduced || progress === end) return stop(armed, press);
        const timing = { duration: 160, easing: "ease-out", fill: "forwards" } as const;
        for (const node of layers) {
          const translate = [node.style.translate, offset(node, end)];
          animations.push(node.animate({ translate }, timing));
        }
        this.pendingSettle = (press) => stop(armed, press);
        animations[0]!.onfinish = animations[0]!.oncancel = () => stop(armed);
      },
    };
  }
}
