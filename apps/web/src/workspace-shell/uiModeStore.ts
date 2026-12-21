import { useSyncExternalStore } from "react";

export type ShellUiMode = "workspace" | "classic";

const STORAGE_KEY = "t3code:workspace-shell:ui-mode:v1";

const listeners = new Set<() => void>();

function readInitialMode(): ShellUiMode {
  if (typeof window === "undefined") return "workspace";
  try {
    const params = new URLSearchParams(window.location.search);
    const queryMode = params.get("ui");
    if (queryMode === "workspace" || queryMode === "classic") {
      window.localStorage.setItem(STORAGE_KEY, queryMode);
      return queryMode;
    }
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "workspace" || stored === "classic") {
      return stored;
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return "workspace";
}

let currentMode: ShellUiMode = readInitialMode();

function emit() {
  for (const listener of listeners) listener();
}

export function getShellUiMode(): ShellUiMode {
  return currentMode;
}

export function setShellUiMode(next: ShellUiMode): void {
  if (next === currentMode) return;
  currentMode = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Ignore storage write errors.
  }
  emit();
}

export function toggleShellUiMode(): void {
  setShellUiMode(currentMode === "workspace" ? "classic" : "workspace");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useShellUiMode(): ShellUiMode {
  return useSyncExternalStore(subscribe, getShellUiMode, () => "workspace");
}
