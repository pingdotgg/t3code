import type { CustomLanguage } from "@t3tools/client-runtime/customLanguages";
import { useSyncExternalStore } from "react";

import { writeFileAtomically } from "../lib/atomic-file";

const EMPTY: readonly CustomLanguage[] = [];
const listeners = new Set<() => void>();
let languages = EMPTY;
let hydrate: Promise<void> | undefined;
let writes = Promise.resolve();

async function getLibraryFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "custom-languages.json");
}

function publish(next: readonly CustomLanguage[]) {
  languages = next;
  for (const listener of listeners) listener();
}

function loadLibrary() {
  hydrate ??= getLibraryFile()
    .then(async (file) => {
      if (!file.exists) return;
      const saved: unknown = JSON.parse(await file.text());
      if (Array.isArray(saved)) publish(saved);
    })
    .catch(() => {});
  return hydrate;
}

export function getCustomLanguages(): readonly CustomLanguage[] {
  return languages;
}

export function subscribeCustomLanguages(listener: () => void): () => void {
  listeners.add(listener);
  void loadLibrary();
  return () => {
    listeners.delete(listener);
  };
}

export function useCustomLanguages() {
  return useSyncExternalStore(subscribeCustomLanguages, getCustomLanguages);
}

function updateLibrary(update: (current: readonly CustomLanguage[]) => readonly CustomLanguage[]) {
  const write = writes.then(async () => {
    await loadLibrary();
    const next = update(languages);
    await writeFileAtomically(await getLibraryFile(), JSON.stringify(next));
    publish(next);
  });
  writes = write.catch(() => {});
  return write;
}

export function installCustomLanguage(language: CustomLanguage) {
  return updateLibrary((current) => [
    ...current.filter(({ locale }) => locale !== language.locale),
    language,
  ]);
}

export function removeCustomLanguage(locale: string) {
  return updateLibrary((current) => current.filter((language) => language.locale !== locale));
}
