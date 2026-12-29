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

export interface ChatListFollowHandle {
  getState(): {
    readonly isAtEnd: boolean;
    readonly indexByKey: (key: string) => number | undefined;
  };
  scrollToEnd(options: { readonly animated: boolean }): Promise<void>;
}

// Longer than the web collapse animation (200 ms).
const COLLAPSE_SETTLE_MS = 500;

/**
 * A held row keeps the list from following its end until the next scroll. Once a collapsed row
 * has shrunk back to the end, follow again. Returns a cancel for when the row toggles again.
 */
export function followChatListEndAfterCollapse(
  list: ChatListFollowHandle,
  rowKey: string,
): () => void {
  // oxlint-disable-next-line effecttsgo/global-timers -- Both clients call this from a press handler, outside an Effect runtime.
  const timer = setTimeout(() => {
    const state = list.getState();
    // The same list can show another thread by now.
    if (state.isAtEnd && state.indexByKey(rowKey) !== undefined) {
      void list.scrollToEnd({ animated: false });
    }
  }, COLLAPSE_SETTLE_MS);
  return () => clearTimeout(timer);
}
