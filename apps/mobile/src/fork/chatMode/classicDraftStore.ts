import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useRef, useState } from "react";

import { isDraftThreadRoute } from "../../features/threads/thread-route-state";
import { writeFileAtomically } from "../../lib/atomic-file";
import { SerializedAsyncQueue } from "../../lib/serialized-async-queue";
import { appAtomRegistry } from "../../state/atom-registry";

const CLASSIC_DRAFTS_DIRECTORY = "composer-drafts";
const CLASSIC_DRAFTS_FILE = "classic-drafts.json";
const CLASSIC_DRAFTS_SCHEMA_VERSION = 1;

const classicDraftKeysAtom = Atom.make(new Set<string>() as ReadonlySet<string>).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:chat-mode:classic-drafts"),
);

const hydratedClassicDraftKeysAtom = Atom.make((get) => {
  ensureClassicDraftsLoaded();
  return get(classicDraftKeysAtom);
}).pipe(Atom.withLabel("mobile:chat-mode:hydrated-classic-drafts"));

// Holds a flow's Classic choice only before its first composer draftKey is allocated.
const pendingClassicByFlowKeyAtom = Atom.make({} as Readonly<Record<string, boolean>>).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:chat-mode:pending-classic-by-flow"),
);

const persistenceQueue = new SerializedAsyncQueue();
let loadPromise: Promise<void> | null = null;
let hydrated = false;
const preHydrationWrites = new Map<string, boolean>();
const keyWriteSeq = new Map<string, number>();
let nextWriteSeq = 0;

async function getClassicDraftsFile() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, CLASSIC_DRAFTS_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, CLASSIC_DRAFTS_FILE);
}

function decodeClassicDraftKeys(raw: string): Set<string> {
  if (raw.trim().length === 0) return new Set();
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) return new Set();
  const keys = (parsed as { readonly classicDraftKeys?: unknown }).classicDraftKeys;
  if (!Array.isArray(keys)) return new Set();
  return new Set(
    keys.filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
  );
}

async function loadPersistedClassicDraftKeys(): Promise<Set<string>> {
  try {
    const file = await getClassicDraftsFile();
    if (!file.exists) return new Set();
    return decodeClassicDraftKeys(await file.text());
  } catch {
    return new Set();
  }
}

async function writePersistedClassicDraftKeys(keys: ReadonlySet<string>): Promise<void> {
  const file = await getClassicDraftsFile();
  const encoded = JSON.stringify({
    schemaVersion: CLASSIC_DRAFTS_SCHEMA_VERSION,
    classicDraftKeys: [...keys],
  });
  await writeFileAtomically(file, encoded);
}

export function ensureClassicDraftsLoaded(): void {
  if (loadPromise !== null) return;
  const loading = loadPersistedClassicDraftKeys().then((persisted) => {
    const merged = new Set(persisted);
    let dirty = false;
    for (const [draftKey, classic] of preHydrationWrites) {
      if (classic) {
        if (!merged.has(draftKey)) dirty = true;
        merged.add(draftKey);
      } else {
        if (merged.has(draftKey)) dirty = true;
        merged.delete(draftKey);
      }
    }
    preHydrationWrites.clear();
    hydrated = true;
    appAtomRegistry.set(classicDraftKeysAtom, merged);
    if (dirty) {
      void persistenceQueue
        .run(() => writePersistedClassicDraftKeys(appAtomRegistry.get(classicDraftKeysAtom)))
        .catch((error) => {
          console.warn("[classic-drafts] failed to persist classic drafts", error);
        });
    }
  });
  loadPromise = loading;
  void loading.catch(() => {
    if (loadPromise === loading) loadPromise = null;
  });
}

export async function waitForClassicDraftsLoaded(): Promise<void> {
  ensureClassicDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }
}

function applyClassicDraftKey(draftKey: string, classic: boolean): boolean {
  keyWriteSeq.set(draftKey, ++nextWriteSeq);
  const current = appAtomRegistry.get(classicDraftKeysAtom);
  if (!hydrated) {
    preHydrationWrites.set(draftKey, classic);
  }
  const alreadyClassic = current.has(draftKey);
  if (alreadyClassic === classic) {
    return false;
  }
  const next = new Set(current);
  if (classic) next.add(draftKey);
  else next.delete(draftKey);
  appAtomRegistry.set(classicDraftKeysAtom, next);
  return hydrated;
}

export function readClassicDraft(draftKey: string | null): boolean {
  return draftKey !== null && appAtomRegistry.get(classicDraftKeysAtom).has(draftKey);
}

function useClassicDraft(draftKey: string | null): boolean {
  const classicKeys = useAtomValue(hydratedClassicDraftKeysAtom);
  return draftKey !== null && classicKeys.has(draftKey);
}

export function setClassicDraft(draftKey: string, classic: boolean): void {
  ensureClassicDraftsLoaded();
  if (!applyClassicDraftKey(draftKey, classic)) return;
  void persistenceQueue
    .run(async () => {
      await waitForClassicDraftsLoaded();
      await writePersistedClassicDraftKeys(appAtomRegistry.get(classicDraftKeysAtom));
    })
    .catch((error) => {
      console.warn("[classic-drafts] failed to persist classic drafts", error);
    });
}

export async function setClassicDraftDurable(draftKey: string, classic: boolean): Promise<void> {
  await waitForClassicDraftsLoaded();
  await persistenceQueue.run(async () => {
    const startSeq = keyWriteSeq.get(draftKey) ?? 0;
    const current = appAtomRegistry.get(classicDraftKeysAtom);
    if (current.has(draftKey) === classic) return;
    const next = new Set(current);
    if (classic) next.add(draftKey);
    else next.delete(draftKey);
    await writePersistedClassicDraftKeys(next);
    const latest = appAtomRegistry.get(classicDraftKeysAtom);
    if (latest === current) {
      appAtomRegistry.set(classicDraftKeysAtom, next);
      return;
    }
    const merged = new Set(latest);
    if ((keyWriteSeq.get(draftKey) ?? 0) === startSeq) {
      if (classic) merged.add(draftKey);
      else merged.delete(draftKey);
    }
    appAtomRegistry.set(classicDraftKeysAtom, merged);
    await writePersistedClassicDraftKeys(merged);
  });
}

export function clearClassicDraft(draftKey: string): void {
  setClassicDraft(draftKey, false);
}

function setPendingFlowClassic(flowKey: string, value: boolean | undefined): void {
  const current = appAtomRegistry.get(pendingClassicByFlowKeyAtom);
  if (value === undefined) {
    if (!(flowKey in current)) return;
    const next = { ...current };
    delete next[flowKey];
    appAtomRegistry.set(pendingClassicByFlowKeyAtom, next);
    return;
  }
  if (current[flowKey] === value) return;
  appAtomRegistry.set(pendingClassicByFlowKeyAtom, { ...current, [flowKey]: value });
}

export function commitAllocatedClassicDraft(
  flowKey: string,
  draftKey: string,
  routeClassicThread: boolean | undefined,
): void {
  const pending = appAtomRegistry.get(pendingClassicByFlowKeyAtom)[flowKey];
  setClassicDraft(draftKey, Boolean(pending ?? routeClassicThread));
  setPendingFlowClassic(flowKey, undefined);
}

export function readFlowClassicThread(
  flowKey: string,
  draftKey: string | null,
  routeClassicThread: boolean | undefined,
): boolean {
  if (draftKey !== null) {
    return readClassicDraft(draftKey);
  }
  const pending = appAtomRegistry.get(pendingClassicByFlowKeyAtom)[flowKey];
  return Boolean(pending ?? routeClassicThread);
}

export function useNewTaskClassicThread(input: {
  readonly flowKey: string;
  readonly activeDraftKey: string | null;
  readonly readDraftKey: () => string | null;
  readonly routeClassicThread: boolean | undefined;
}): {
  readonly classicThread: boolean;
  readonly setClassicThread: (value: boolean) => void;
} {
  const classicKeys = useAtomValue(hydratedClassicDraftKeysAtom);
  const pendingByFlow = useAtomValue(pendingClassicByFlowKeyAtom);

  const classicThread =
    input.activeDraftKey !== null
      ? classicKeys.has(input.activeDraftKey)
      : Boolean(pendingByFlow[input.flowKey] ?? input.routeClassicThread);

  const setClassicThread = (value: boolean) => {
    const currentDraftKey = input.readDraftKey() ?? input.activeDraftKey;
    if (currentDraftKey !== null) {
      setClassicDraft(currentDraftKey, value);
      return;
    }
    setPendingFlowClassic(input.flowKey, value);
  };

  return { classicThread, setClassicThread };
}

interface StackRouteLike {
  readonly key?: string;
  readonly name: string;
  readonly params?: object;
}

/**
 * Reads an explicit Classic-thread toggle carried from `NewTaskProject` when it pushed
 * `AddProject`, mirroring `chooserDraftKey` on the navigation stack.
 */
export function chooserClassicThread(routes: ReadonlyArray<StackRouteLike>): boolean | undefined {
  const chooserIndex = routes.findLastIndex((route) => !route.name.startsWith("AddProject"));
  if (chooserIndex < 0 || routes[chooserIndex]?.name !== "NewTaskProject") return undefined;
  const addProjectRoute = routes[chooserIndex + 1];
  if (addProjectRoute?.name !== "AddProject") return undefined;
  const classicThread = (addProjectRoute.params as { readonly classicThread?: unknown } | undefined)
    ?.classicThread;
  return typeof classicThread === "boolean" ? classicThread : undefined;
}

export function applyChooserClassicThread<T extends { readonly draftId?: string }>(
  routes: ReadonlyArray<StackRouteLike>,
  draft: T,
): T & { readonly classicThread?: boolean } {
  const classicThread = chooserClassicThread(routes);
  if (classicThread === undefined) return draft;
  if (draft.draftId !== undefined) {
    setClassicDraft(draft.draftId, classicThread);
  }
  return { ...draft, classicThread };
}

interface NavigationLike {
  readonly getState: () =>
    | {
        readonly routeNames: ReadonlyArray<string>;
        readonly index: number;
        readonly routes: ReadonlyArray<StackRouteLike>;
      }
    | undefined;
  readonly getParent: () => NavigationLike | undefined;
}

export function useStandaloneClassicPicker(input: {
  readonly navigation: NavigationLike;
  readonly routeKey: string | undefined;
  readonly routeDraftId: string | undefined;
  readonly flowClassicThread: boolean | undefined;
}) {
  const root = input.navigation.getState()?.routeNames.includes("NewTaskProject")
    ? input.navigation
    : input.navigation.getParent();
  const rootState = root?.getState();
  const pickerIndex =
    rootState === undefined
      ? -1
      : input.routeKey !== undefined
        ? rootState.routes.findIndex((candidate) => candidate.key === input.routeKey)
        : rootState.routes.findLastIndex((candidate) => candidate.name === "NewTaskProject");
  const previousRoute = pickerIndex > 0 ? rootState?.routes[pickerIndex - 1] : undefined;
  const attachedToDraft = input.routeDraftId === undefined && isDraftThreadRoute(previousRoute);

  const persistedRouteDraftClassic = useClassicDraft(
    attachedToDraft ? null : (input.routeDraftId ?? null),
  );
  const [classicOverride, setClassicOverride] = useState<boolean | null>(null);
  const classicOverrideRef = useRef<boolean | null>(null);

  const standaloneClassic =
    classicOverride ?? (input.routeDraftId !== undefined ? persistedRouteDraftClassic : false);

  const onToggleStandalone = (value: boolean) => {
    classicOverrideRef.current = value;
    setClassicOverride(value);
  };

  const commitSelection = (draftId: string | undefined): { readonly classicThread?: boolean } => {
    const selected = classicOverrideRef.current;
    if (selected === null) return {};
    if (draftId !== undefined) {
      setClassicDraft(draftId, selected);
    }
    return { classicThread: selected };
  };

  const addProjectParams = (): { readonly classicThread?: boolean } | undefined => {
    if (attachedToDraft) {
      return input.flowClassicThread === undefined
        ? undefined
        : { classicThread: input.flowClassicThread };
    }
    return classicOverrideRef.current === null
      ? undefined
      : { classicThread: classicOverrideRef.current };
  };

  return {
    toggleProps: attachedToDraft
      ? {}
      : {
          classic: standaloneClassic,
          onToggle: onToggleStandalone,
        },
    commitSelection,
    addProjectParams,
  };
}

export function resetClassicDraftStoreForTests(): void {
  loadPromise = null;
  hydrated = false;
  preHydrationWrites.clear();
  keyWriteSeq.clear();
  nextWriteSeq = 0;
  appAtomRegistry.set(classicDraftKeysAtom, new Set());
  appAtomRegistry.set(pendingClassicByFlowKeyAtom, {});
}
