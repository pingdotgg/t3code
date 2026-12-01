import type { CustomLanguage } from "@t3tools/client-runtime/customLanguages";

const STORAGE_KEY = "t3:custom-languages";
const EMPTY: readonly CustomLanguage[] = [];
const listeners = new Set<() => void>();
let stored: string | null | undefined;
let languages = EMPTY;

export function getCustomLanguages(): readonly CustomLanguage[] {
  if (stored === undefined && typeof window !== "undefined") {
    refreshLanguages();
  }
  return languages;
}

function refreshLanguages(): void {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (stored === raw) return;
    stored = raw;
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    languages = Array.isArray(parsed) ? parsed : EMPTY;
  } catch {
    stored = null;
    languages = EMPTY;
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

function handleStorage(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  const previous = languages;
  refreshLanguages();
  if (languages !== previous) notify();
}

export function subscribeCustomLanguages(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("storage", handleStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", handleStorage);
  };
}

function saveLanguages(next: readonly CustomLanguage[]): void {
  const raw = JSON.stringify(next);
  window.localStorage.setItem(STORAGE_KEY, raw);
  stored = raw;
  languages = next;
  notify();
}

export function installCustomLanguage(language: CustomLanguage): void {
  refreshLanguages();
  saveLanguages([...languages.filter(({ locale }) => locale !== language.locale), language]);
}

export function removeCustomLanguage(locale: string): void {
  refreshLanguages();
  saveLanguages(languages.filter((language) => language.locale !== locale));
}
