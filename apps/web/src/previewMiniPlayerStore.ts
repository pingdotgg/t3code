import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DevicePlatform } from "@t3tools/contracts/device";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

export interface PreviewMiniPlayerPosition {
  readonly x: number;
  readonly y: number;
}

export interface PreviewMiniPlayerSize {
  readonly width: number;
  readonly height: number;
}

export type PreviewMiniPlayerSource =
  | {
      readonly kind: "browser";
      readonly tabId: string;
      /** A side chat's tab floating over the chat whose panel hosts that side chat. */
      readonly threadId?: ThreadId;
    }
  | {
      readonly kind: "device";
      readonly hostId: string;
      readonly deviceId: string;
      readonly platform: DevicePlatform;
      readonly name: string;
    };

export interface PreviewMiniPlayerState {
  readonly source: PreviewMiniPlayerSource;
  readonly position: PreviewMiniPlayerPosition | null;
  readonly width: number | null;
}

interface PreviewMiniPlayerStoreState {
  readonly byThreadKey: Record<string, PreviewMiniPlayerState>;
  readonly open: (ref: ScopedThreadRef, source: PreviewMiniPlayerSource) => void;
  readonly close: (ref: ScopedThreadRef) => void;
  /** `sourceKey` guards against a drag that outlives the source it started on. */
  readonly move: (
    ref: ScopedThreadRef,
    sourceKey: string,
    position: PreviewMiniPlayerPosition,
  ) => void;
  readonly resize: (
    ref: ScopedThreadRef,
    sourceKey: string,
    width: number,
    position?: PreviewMiniPlayerPosition,
  ) => void;
  readonly removeThread: (ref: ScopedThreadRef) => void;
  /** Takes a floating browser along to the machine a thread moved to; `tabIds` as it continues there. */
  readonly moveThread: (
    from: ScopedThreadRef,
    to: ScopedThreadRef,
    tabIds: ReadonlyMap<string, string>,
  ) => void;
}

export function previewMiniPlayerSourceKey(source: PreviewMiniPlayerSource): string {
  return source.kind === "browser"
    ? `browser:${source.tabId}`
    : `device:${encodeURIComponent(source.hostId)}:${encodeURIComponent(source.deviceId)}`;
}

export const browserMiniPlayerSource = (
  tabId: string,
  threadId?: ThreadId,
): PreviewMiniPlayerSource => ({
  kind: "browser",
  tabId,
  ...(threadId === undefined ? {} : { threadId }),
});

/** The thread whose preview state backs a floating source shown over `ref`'s chat. */
export function previewMiniPlayerSourceThreadRef(
  ref: ScopedThreadRef,
  source: PreviewMiniPlayerSource,
): ScopedThreadRef {
  return source.kind === "browser" && source.threadId !== undefined
    ? scopeThreadRef(ref.environmentId, source.threadId)
    : ref;
}

export const usePreviewMiniPlayerStore = create<PreviewMiniPlayerStoreState>()((set) => ({
  byThreadKey: {},
  open: (ref, source) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const current = state.byThreadKey[threadKey];
      if (
        current &&
        previewMiniPlayerSourceKey(current.source) === previewMiniPlayerSourceKey(source)
      ) {
        return state;
      }
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [threadKey]: {
            source,
            position: current?.position ?? null,
            width: current?.width ?? null,
          },
        },
      };
    }),
  close: (ref) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      if (!(threadKey in state.byThreadKey)) return state;
      const { [threadKey]: _closed, ...byThreadKey } = state.byThreadKey;
      return { byThreadKey };
    }),
  move: (ref, sourceKey, position) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const current = state.byThreadKey[threadKey];
      if (!current || previewMiniPlayerSourceKey(current.source) !== sourceKey) return state;
      if (current.position?.x === position.x && current.position.y === position.y) return state;
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [threadKey]: { ...current, position },
        },
      };
    }),
  resize: (ref, sourceKey, width, position) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const current = state.byThreadKey[threadKey];
      if (
        !current ||
        previewMiniPlayerSourceKey(current.source) !== sourceKey ||
        (current.width === width &&
          (!position || (current.position?.x === position.x && current.position.y === position.y)))
      ) {
        return state;
      }
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [threadKey]: {
            ...current,
            width,
            position: position ?? current.position,
          },
        },
      };
    }),
  moveThread: (from, to, tabIds) =>
    set((state) => {
      const { [scopedThreadKey(from)]: player, ...byThreadKey } = state.byThreadKey;
      if (!player) return state;
      const tabId =
        player.source.kind === "browser" && player.source.threadId === undefined
          ? tabIds.get(player.source.tabId)
          : undefined;
      if (tabId === undefined) return { byThreadKey };
      return {
        byThreadKey: {
          ...byThreadKey,
          [scopedThreadKey(to)]: { ...player, source: browserMiniPlayerSource(tabId) },
        },
      };
    }),
  removeThread: (ref) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      if (!(threadKey in state.byThreadKey)) return state;
      const { [threadKey]: _removed, ...byThreadKey } = state.byThreadKey;
      return { byThreadKey };
    }),
}));

export function selectThreadPreviewMiniPlayer(
  byThreadKey: Record<string, PreviewMiniPlayerState>,
  ref: ScopedThreadRef | null | undefined,
): PreviewMiniPlayerState | null {
  if (!ref) return null;
  return byThreadKey[scopedThreadKey(ref)] ?? null;
}
