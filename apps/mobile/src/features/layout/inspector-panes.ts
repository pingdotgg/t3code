import { useEffect, useState, type ReactNode } from "react";

export interface InspectorPane {
  readonly key: string;
  readonly render: () => ReactNode;
  /** Opening one of these panes soon mounts the others too, so switching between them is instant. */
  readonly prewarm?: boolean;
}

/** What a route shows in the workspace's inspector: its panes and the one on screen. */
export interface InspectorContent {
  readonly panes: ReadonlyArray<InspectorPane>;
  readonly active: string;
  /** A failed pane renders again when one of these changes. */
  readonly resetKeys?: ReadonlyArray<unknown>;
}

const PREWARM_DELAY_MS = 350;

/**
 * The panes to keep mounted: active pane plus prewarmed sibling panes while the inspector is open.
 * When the inspector closes or switches to a heavy preview (such as a side chat), inactive panes
 * unmount so hidden files/git trees don't retain subscriptions and shadow nodes.
 */
export function useMountedInspectorPanes(
  content: InspectorContent | undefined,
  options?: { readonly visible?: boolean },
) {
  const visible = options?.visible ?? true;
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const active = visible ? content?.active : undefined;
  const prewarms = visible ? (content?.panes.filter((pane) => pane.prewarm) ?? []) : [];
  const activeIsPrewarmed = prewarms.some((pane) => pane.key === active);
  const prewarmSignature = activeIsPrewarmed ? prewarms.map((pane) => pane.key).join("\n") : "";

  if (!visible) {
    if (opened.size > 0) setOpened(new Set());
  } else if (active !== undefined) {
    if (!activeIsPrewarmed) {
      // Heavy previews (e.g. side chats) release previously prewarmed files/git subtrees.
      if (opened.size !== 1 || !opened.has(active)) {
        setOpened(new Set([active]));
      }
    } else {
      const prewarmKeys = new Set(prewarms.map((pane) => pane.key));
      let hasStale = false;
      for (const key of opened) {
        if (!prewarmKeys.has(key)) {
          hasStale = true;
          break;
        }
      }
      if (!opened.has(active) || hasStale) {
        const next = new Set<string>();
        for (const key of opened) {
          if (prewarmKeys.has(key)) next.add(key);
        }
        next.add(active);
        setOpened(next);
      }
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prewarms the other panes on a timer after one opens
  useEffect(() => {
    if (prewarmSignature === "") return;
    const timeout = setTimeout(() => {
      setOpened((current) => {
        const keys = prewarmSignature.split("\n");
        return keys.every((key) => current.has(key)) ? current : new Set([...current, ...keys]);
      });
    }, PREWARM_DELAY_MS);
    return () => clearTimeout(timeout);
  }, [prewarmSignature]);

  if (!visible) return [];
  return content?.panes.filter((pane) => opened.has(pane.key)) ?? [];
}
