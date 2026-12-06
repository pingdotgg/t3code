import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";

// RN Modals move native window focus and close the keyboard. Keep composer menus in-window.
interface OverlayEntry {
  readonly content: ReactNode;
  readonly modal: boolean;
}

type Entries = ReadonlyMap<number, OverlayEntry>;

let nextKey = 0;

function allocateKey() {
  return nextKey++;
}
const entries = new Map<number, OverlayEntry>();
const listeners = new Set<() => void>();
let snapshot: Entries = new Map();

function emit() {
  snapshot = new Map(entries);
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return snapshot;
}

export function OverlayPortal(props: { readonly children: ReactNode; readonly modal?: boolean }) {
  const [key] = useState(allocateKey);

  // RN has no createPortal, so projecting into the out-of-tree host has to
  // happen after commit. No dependency array: re-project after every render so
  // the host always shows the current content (menus re-render while open —
  // drill-in, theme).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- projects children into the out-of-tree overlay host store after every commit
  useEffect(() => {
    entries.set(key, { content: props.children, modal: props.modal === true });
    emit();
  });

  // Removal is unmount-only: deleting on every re-projection would move the
  // entry to the end of the map and restack it above overlays opened later.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes this entry from the overlay host store on unmount
  useEffect(
    () => () => {
      entries.delete(key);
      emit();
    },
    [key],
  );

  return null;
}

export function OverlayPortalHost() {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  if (current.size === 0) {
    return null;
  }
  const overlays = [...current.entries()];
  return (
    <View
      pointerEvents="box-none"
      className="absolute inset-0"
      accessibilityViewIsModal={overlays.some(([, entry]) => entry.modal)}
    >
      {overlays.map(([key, entry]) => (
        <View key={key} pointerEvents="box-none" className="absolute inset-0">
          {entry.content}
        </View>
      ))}
    </View>
  );
}
