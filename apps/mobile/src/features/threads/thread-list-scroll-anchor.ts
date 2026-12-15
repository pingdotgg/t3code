import { useRef } from "react";
import { sortedAheadOf } from "@t3tools/client-runtime/state/thread-list";
import { scopedThreadKey } from "../../lib/scopedEntities";
import type { ThreadListRowItem } from "./threadList";
import type { ThreadListShelfSpacerItem } from "./thread-list-shelf-anchor";

type ScrollAnchorItem =
  | ThreadListRowItem
  | ThreadListShelfSpacerItem
  | { readonly type: "list-show-more"; readonly key: string };

interface AnchorSnapshot<ItemT extends ScrollAnchorItem> {
  readonly items: ReadonlyArray<ItemT>;
  readonly enabled: boolean;
  readonly environmentId: string | null;
  readonly projectKey: string | null;
}

/** `next` only adds unpinned active rows to `prev`, above any shelf, and keeps the rest as is. */
export function isSimpleActiveInsertion<ItemT extends ScrollAnchorItem>(
  prev: ReadonlyArray<ItemT>,
  next: ReadonlyArray<ItemT>,
): boolean {
  if (prev.length === 0 || next.length <= prev.length) return false;
  let i = 0;
  let seenShelf = false;
  for (const item of next) {
    const old = prev[i];
    if (old?.key === item.key) {
      if (old.type !== item.type) return false;
      if (
        old.type === "list-thread" &&
        item.type === "list-thread" &&
        (old.item.pinned !== item.item.pinned ||
          old.item.variant !== item.item.variant ||
          old.item.snoozed !== item.item.snoozed)
      ) {
        return false;
      }
      if (
        old.type === "list-project-folder" &&
        item.type === "list-project-folder" &&
        old.collapsed !== item.collapsed
      ) {
        return false;
      }
      if (
        old.type === "list-project-folder-more" &&
        item.type === "list-project-folder-more" &&
        old.hiddenCount !== item.hiddenCount
      ) {
        return false;
      }
      if (
        old.type === "list-group" &&
        item.type === "list-group" &&
        old.heading.collapsed !== item.heading.collapsed
      ) {
        return false;
      }
      if ("expanded" in old && "expanded" in item && old.expanded !== item.expanded) return false;
      if (
        item.type !== "list-thread" &&
        item.type !== "list-group" &&
        item.type !== "list-pending" &&
        item.type !== "list-project-folder" &&
        item.type !== "list-project-folder-more"
      ) {
        seenShelf = true;
      }
      i++;
    } else if (
      seenShelf ||
      item.type !== "list-thread" ||
      (item.item.variant !== "card" && item.item.variant !== "folder") ||
      item.item.pinned ||
      item.item.snoozed
    ) {
      return false;
    }
  }
  return i === prev.length;
}

/**
 * Keeps a scrolled reader's rows in place when new active chats arrive above them, and keeps the
 * selected row in place when a send sorts it ahead. Put `bindContainer` on the view that wraps
 * the list.
 */
export function useThreadListScrollAnchor<ItemT extends ScrollAnchorItem>(
  items: ReadonlyArray<ItemT>,
  enabled: boolean,
  environmentId: string | null,
  projectKey: string | null,
  getListState: () => { readonly isAtStart: boolean; readonly scroll: number } | undefined,
  selectedThreadKey: string | null,
) {
  const committedRef = useRef<AnchorSnapshot<ItemT> | null>(null);
  const cachedRef = useRef<{
    next: AnchorSnapshot<ItemT>;
    allowed: boolean;
    followKey: string | null;
  } | null>(null);
  const next: AnchorSnapshot<ItemT> = { items, enabled, environmentId, projectKey };
  // Runs on the list wrapper in commitLayoutEffects after LegendList reads committedRef.
  const bindContainer = (node: unknown) => {
    if (node !== null) committedRef.current = next;
  };
  const shouldRestorePosition = (item: ItemT, _index: number, data: ReadonlyArray<ItemT>) => {
    if (item.type === "list-shelf-spacer") return false;
    if (cachedRef.current?.next !== next) {
      const prev = committedRef.current;
      const state = getListState();
      const comparable =
        data === items &&
        enabled &&
        prev !== null &&
        prev.enabled &&
        prev.environmentId === environmentId &&
        prev.projectKey === projectKey &&
        state !== undefined &&
        !state.isAtStart &&
        state.scroll > 0;
      const selectedKey =
        selectedThreadKey === null
          ? undefined
          : items.find(
              (entry) =>
                entry.type === "list-thread" &&
                scopedThreadKey(entry.item.thread.environmentId, entry.item.thread.id) ===
                  selectedThreadKey,
            )?.key;
      // LegendList keeps the first previously visible row that may restore in place, so a
      // selected row that was out of view leaves the scroll alone.
      const followKey =
        comparable &&
        selectedKey !== undefined &&
        sortedAheadOf(
          prev.items.map((entry) => entry.key),
          items.map((entry) => entry.key),
          selectedKey,
        )
          ? selectedKey
          : null;
      cachedRef.current = {
        next,
        allowed: comparable && isSimpleActiveInsertion(prev.items, items),
        followKey,
      };
    }
    const { allowed, followKey } = cachedRef.current;
    return allowed || item.key === followKey;
  };
  return {
    bindContainer,
    maintainVisibleContentPosition: {
      data: true as const,
      size: true as const,
      shouldRestorePosition,
    },
  };
}
