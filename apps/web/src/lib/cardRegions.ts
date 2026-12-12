import type { MouseEvent } from "react";

// Only registered presentation state may change during navigation. Never replay a click
// from a persisted citation, which could submit a form or make a choice.
const disclosures = new WeakMap<HTMLElement, (region: string) => boolean>();

export function registerCardDisclosure(reveal: (region: string) => boolean) {
  return (node: HTMLElement | null) => {
    if (!node) return;
    disclosures.set(node, reveal);
    return () => {
      disclosures.delete(node);
    };
  };
}

export async function revealCardRegion(source: HTMLElement, region: string): Promise<void> {
  const view = source.ownerDocument.defaultView;
  if (!view) return;
  // Each disclosure can mount the next. Wait for lazy cards and React commits,
  // but don't hang navigation on a deleted suggestion or stale region.
  const deadline = view.performance.now() + 1500;
  while (source.isConnected) {
    const target = source.querySelector<HTMLElement>(
      `[data-citation-region="${CSS.escape(region)}"]`,
    );
    if (target) {
      const list = target.closest("details > ul");
      if (list && source.contains(list)) {
        list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top;
      }
      return;
    }
    const changed = [...source.querySelectorAll<HTMLElement>("[data-card-disclosure]")].some(
      (node) => disclosures.get(node)?.(region),
    );
    if (
      (!changed && !source.querySelector("[data-card-loading]")) ||
      view.performance.now() > deadline
    )
      return;
    await new Promise<void>((resolve) => view.requestAnimationFrame(() => resolve()));
  }
}

export function preventCardSelectionClick(event: MouseEvent<HTMLElement>) {
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (
    event.detail &&
    selection &&
    !selection.isCollapsed &&
    event.currentTarget.contains(selection.anchorNode) &&
    selection.containsNode(event.target as Node, true)
  ) {
    event.preventDefault();
    event.stopPropagation();
  }
}
