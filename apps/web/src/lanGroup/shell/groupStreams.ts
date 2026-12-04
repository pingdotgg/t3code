import {
  LAN_GROUP_SNAPSHOT_MESSAGE_LIMIT,
  type LanGroupId,
  type LanGroupStreamItem,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { getLanGroupClient } from "../client/hooks";
import {
  applyLanGroupStreamItem,
  EMPTY_LAN_GROUP_VIEW,
  type LanGroupViewState,
} from "../client/reduce";

/**
 * One subscription per group, shared by the group page and the @ alerts, so an open group costs
 * one stream (one socket in the browser). A long session keeps only the newest messages.
 */
export interface LanGroupWatcher {
  /** `item` is null for the catch-up a new watcher gets. */
  readonly onView: (
    view: LanGroupViewState,
    item: LanGroupStreamItem | null,
    previous: LanGroupViewState,
  ) => void;
  readonly onError?: (error: unknown) => void;
}

interface Entry {
  view: LanGroupViewState;
  error: { readonly value: unknown } | null;
  readonly watchers: Set<LanGroupWatcher>;
  stop: () => void;
}

const MAX_KEPT_MESSAGES = LAN_GROUP_SNAPSHOT_MESSAGE_LIMIT * 2;
const entries = new Map<LanGroupId, Entry>();

function keepRecent(view: LanGroupViewState): LanGroupViewState {
  const snapshot = view.snapshot;
  if (snapshot === null || snapshot.messages.length <= MAX_KEPT_MESSAGES) return view;
  return {
    ...view,
    snapshot: { ...snapshot, messages: snapshot.messages.slice(-MAX_KEPT_MESSAGES) },
  };
}

export function watchLanGroup(groupId: LanGroupId, watcher: LanGroupWatcher): () => void {
  let entry = entries.get(groupId);
  if (entry === undefined) {
    const created: Entry = {
      view: EMPTY_LAN_GROUP_VIEW,
      error: null,
      watchers: new Set([watcher]),
      stop: () => undefined,
    };
    entries.set(groupId, created);
    created.stop = getLanGroupClient().subscribeGroup(
      groupId,
      (item) => {
        const previous = created.view;
        created.view = keepRecent(applyLanGroupStreamItem(previous, item));
        if (item.type === "snapshot") created.error = null;
        for (const each of created.watchers) each.onView(created.view, item, previous);
      },
      (error) => {
        created.error = { value: error };
        for (const each of created.watchers) each.onError?.(error);
      },
    );
    entry = created;
  } else {
    entry.watchers.add(watcher);
    watcher.onView(entry.view, null, entry.view);
    if (entry.error !== null) watcher.onError?.(entry.error.value);
  }
  const current = entry;
  return () => {
    current.watchers.delete(watcher);
    if (current.watchers.size > 0 || entries.get(groupId) !== current) return;
    entries.delete(groupId);
    current.stop();
  };
}

/** The group's view and the last error its stream reported, from the shared subscription. */
export function useLanGroupStream(groupId: LanGroupId): {
  readonly view: LanGroupViewState;
  readonly error: unknown;
} {
  const [state, setState] = useState<{ view: LanGroupViewState; error: unknown }>({
    view: EMPTY_LAN_GROUP_VIEW,
    error: null,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the group's shared stream open while mounted
  useEffect(
    () =>
      watchLanGroup(groupId, {
        onView: (view, item) =>
          setState((current) => ({
            view,
            error: item?.type === "snapshot" ? null : current.error,
          })),
        onError: (error) => setState((current) => ({ ...current, error })),
      }),
    [groupId],
  );
  return state;
}
