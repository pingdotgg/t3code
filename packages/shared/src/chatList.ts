export const CHAT_LIST_ANCHOR_OFFSET = 16;

export interface ChatListAnchoredEndSpace {
  readonly anchorIndex: number;
  readonly anchorOffset: number;
}

export interface ChatListAnchorOptions {
  readonly anchorOffset?: number;
}

export function resolveChatListAnchoredEndSpace<Item, AnchorId>(
  items: ReadonlyArray<Item>,
  anchorId: AnchorId | null,
  getAnchorId: (item: Item) => AnchorId | null,
  options: ChatListAnchorOptions = {},
): ChatListAnchoredEndSpace | undefined {
  if (anchorId === null) {
    return undefined;
  }

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }

    const itemAnchorId = getAnchorId(item);
    if (itemAnchorId === null) {
      continue;
    }

    return itemAnchorId === anchorId
      ? {
          anchorIndex: index,
          anchorOffset: options.anchorOffset ?? CHAT_LIST_ANCHOR_OFFSET,
        }
      : undefined;
  }

  return undefined;
}

export interface ChatListFoldHandle {
  getState(): {
    readonly isAtEnd: boolean;
    readonly isFollowingEnd: boolean;
    readonly indexByKey: (key: string) => number | undefined;
  };
  cancelScroll(): void;
  anchorVisibleContent(): { readonly key: string } | undefined;
  scrollToEnd(options: { readonly animated: boolean }): Promise<void>;
}

// Longer than the web collapse animation (200 ms).
const COLLAPSE_SETTLE_MS = 300;

/**
 * Keeps a fold's title in place while it toggles. Holding the list stops it from following its
 * end, so a reader who was following when they opened folds follows again once those are closed,
 * unless they scrolled in between. Output can arrive meanwhile, so being at the end is no test.
 * `contains` also holds for a fold and itself: closing a fold hides the open folds inside it.
 */
export function createChatListFoldHold<Fold>(contains: (outer: Fold, inner: Fold) => boolean) {
  const openFolds = new Set<Fold>();
  let wasFollowing = false;
  let heldKey: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const forget = () => {
    wasFollowing = false;
    openFolds.clear();
  };
  return {
    readerScrolled: forget,
    /** Call before the fold toggles. Returns whether the list will follow its end again. */
    toggle: (list: ChatListFoldHandle, fold: Fold, opening: boolean): boolean => {
      clearTimeout(timer);
      const state = list.getState();
      // The same list shows other threads too.
      const sameThread = heldKey !== undefined && state.indexByKey(heldKey) !== undefined;
      if (state.isFollowingEnd || !sameThread) forget();
      wasFollowing ||= state.isFollowingEnd;
      list.cancelScroll();
      const key = list.anchorVisibleContent()?.key;
      heldKey = key;
      if (opening) {
        openFolds.add(fold);
        return false;
      }
      for (const open of openFolds) if (contains(fold, open)) openFolds.delete(open);
      // oxlint-disable-next-line effecttsgo/global-timers -- Both clients call this from a press handler, outside an Effect runtime.
      timer = setTimeout(() => {
        const settled = list.getState();
        if (key === undefined || settled.indexByKey(key) === undefined) return;
        if (!settled.isAtEnd && !(wasFollowing && openFolds.size === 0)) return;
        forget();
        void list.scrollToEnd({ animated: false });
      }, COLLAPSE_SETTLE_MS);
      return wasFollowing && openFolds.size === 0;
    },
  };
}
