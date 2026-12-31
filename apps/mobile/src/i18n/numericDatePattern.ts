import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

let datePattern: string | undefined;
const listeners = new Set<() => void>();

async function refresh(): Promise<void> {
  const next = await requireNativeModule<{ numericDatePattern(): Promise<string | null> }>(
    "T3NativeControls",
  ).numericDatePattern();
  if (next === (datePattern ?? null)) return;
  datePattern = next ?? undefined;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Reads the iPhone's numeric date pattern in the background, now and on each return to the app, so
 * neither launch nor opening a thread waits for it. Android has no such setting.
 */
export function watchNumericDatePattern(): (() => void) | undefined {
  if (Platform.OS !== "ios") return undefined;
  void refresh();
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") void refresh();
  });
  return () => subscription.remove();
}

/** The device's numeric date pattern such as `d.M.y`, once read. */
export function useNumericDatePattern(): string | undefined {
  return useSyncExternalStore(subscribe, () => datePattern);
}
