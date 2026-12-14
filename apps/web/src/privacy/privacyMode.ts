import { useSyncExternalStore } from "react";

/**
 * Presentation-only redaction for screen sharing and demos. It is deliberately
 * client-local: per tab, never sent to the server or into settings sync.
 */
export const PRIVACY_MODE_STORAGE_KEY = "t3code:privacy-mode";

export interface PrivacyModeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): PrivacyModeStorage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Reads the stored value without a provider, so the first render already sees it. */
export function readPersistedPrivacyMode(
  storage: PrivacyModeStorage | null = defaultStorage(),
): boolean {
  if (storage === null) return false;
  try {
    return storage.getItem(PRIVACY_MODE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function persistPrivacyMode(storage: PrivacyModeStorage | null, enabled: boolean): void {
  if (storage === null) return;
  try {
    storage.setItem(PRIVACY_MODE_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // A blocked quota or a privacy-restricted storage keeps the in-memory state working.
  }
}

/**
 * Mirrors the flag onto the root element so a single CSS rule can mask the marked
 * regions. Deleting the attribute restores the real text without a re-render.
 */
export function syncPrivacyModeDocumentAttribute(next: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (next) root.dataset.privacyMode = "on";
  else delete root.dataset.privacyMode;
}

// Read synchronously at module load, before React renders anything.
let enabled = readPersistedPrivacyMode();
// Mask the first paint too; the inline script in index.html covers the window before this runs.
syncPrivacyModeDocumentAttribute(enabled);
const listeners = new Set<() => void>();

export function isPrivacyModeEnabled(): boolean {
  return enabled;
}

export function setPrivacyModeEnabled(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  persistPrivacyMode(defaultStorage(), next);
  syncPrivacyModeDocumentAttribute(next);
  for (const listener of listeners) listener();
}

export function subscribePrivacyMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePrivacyModeEnabled(): boolean {
  return useSyncExternalStore(subscribePrivacyMode, isPrivacyModeEnabled, isPrivacyModeEnabled);
}

const GENERIC_BRANCH_PATTERN =
  /^(?:refs\/heads\/|(?:refs\/remotes\/)?(?:origin|upstream)\/)?(?:main|master)$/i;

/** Default branches carry no identifying context; custom and feature branches do. */
export function isSensitiveBranchName(branch: string | null | undefined): boolean {
  const trimmed = branch?.trim();
  return Boolean(trimmed) && !GENERIC_BRANCH_PATTERN.test(trimmed!);
}
