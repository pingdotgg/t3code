import { getMessages } from "gt-react-native";
import * as QuickActions from "expo-quick-actions";
import { Platform } from "react-native";
import type { NavigationState } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { whenLaunchIdle } from "../../lib/launchSettled";
import { whenRootNavigationReady } from "../../lib/rootNavigation";
import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { environmentCatalog } from "../../connection/catalog";
import {
  loadRecentThreadShortcuts,
  saveRecentThreadShortcuts,
  type RecentThreadShortcut,
} from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import {
  activeThreadRef,
  buildShortcutActions,
  shortcutHref,
  withRecentThreadShortcut,
} from "./appShortcuts";

export interface RecentThreadShortcutsDependencies {
  readonly load: () => Promise<ReadonlyArray<RecentThreadShortcut>>;
  readonly save: (recents: ReadonlyArray<RecentThreadShortcut>) => Promise<void>;
  readonly publish: (recents: ReadonlyArray<RecentThreadShortcut>) => Promise<void>;
}

/**
 * Keeps the launcher's recent-thread list. Recording waits for the persisted
 * list so the first thread opened after a cold start cannot clobber older
 * entries, and a failed load never persists its empty fallback over valid
 * history until a real thread open makes the in-memory list the new truth.
 */
export function createRecentThreadShortcuts(dependencies: RecentThreadShortcutsDependencies) {
  let recents: ReadonlyArray<RecentThreadShortcut> | null = null;
  let persistable = false;
  let active: RecentThreadShortcut | null = null;
  let savedEnvironmentIds: ReadonlySet<string> | null = null;
  // Serialize saves so older lists cannot overwrite newer ones.
  let saveQueue: Promise<unknown> = Promise.resolve();

  const commit = (next: ReadonlyArray<RecentThreadShortcut>) => {
    recents = next;
    if (persistable) {
      saveQueue = saveQueue.then(
        () =>
          dependencies.save(next).catch((error: unknown) => {
            console.warn("[app-shortcuts] failed to persist recent threads", error);
          }),
        () => undefined,
      );
    }
    publish(next);
  };

  const publish = (list: ReadonlyArray<RecentThreadShortcut>) => {
    void dependencies.publish(list).catch((error: unknown) => {
      console.warn("[app-shortcuts] failed to update launcher shortcuts", error);
    });
  };

  const isSaved = (thread: RecentThreadShortcut) =>
    savedEnvironmentIds?.has(thread.environmentId) ?? true;

  const withActive = (list: ReadonlyArray<RecentThreadShortcut>) => {
    if (active === null || !isSaved(active)) return list;
    const next = withRecentThreadShortcut(list, active);
    if (next !== list) persistable = true;
    return next;
  };

  const loaded = dependencies.load().then(
    (threads) => {
      persistable = true;
      const next = withActive(threads.filter(isSaved));
      if (
        next.length === threads.length &&
        next.every((thread, index) => thread === threads[index])
      ) {
        recents = threads;
        return;
      }
      commit(next);
    },
    (error: unknown) => {
      console.warn("[app-shortcuts] failed to load recent threads", error);
      commit(withActive([]));
    },
  );

  return {
    loaded,
    /** Resolves once every save issued so far has finished. */
    saved: () => saveQueue,
    recordActiveThread(next: RecentThreadShortcut | null): void {
      active = next;
      if (recents === null || next === null) return;
      const updated = withActive(recents);
      if (updated !== recents) commit(updated);
    },
    retainEnvironments(next: ReadonlySet<string>): void {
      savedEnvironmentIds = next;
      if (recents === null) return;
      const kept = recents.filter(isSaved);
      if (kept.length !== recents.length) commit(kept);
    },
    /** Publishes the current list again, for titles that follow the UI language. */
    republish(): void {
      if (recents !== null) publish(recents);
    },
  };
}

let installedRecents: ReturnType<typeof createRecentThreadShortcuts> | null = null;

export function republishAppShortcuts(): void {
  installedRecents?.republish();
}

const activeThreadRefAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:app-shortcuts-active-thread-ref"),
);

const activeThreadShortcutAtom = Atom.make((get): RecentThreadShortcut | null => {
  const ref = get(activeThreadRefAtom);
  if (ref === null) return null;
  const title = get(environmentThreadShells.threadShellAtom(ref))?.title ?? "";
  return { environmentId: ref.environmentId, threadId: ref.threadId, title };
}).pipe(
  Atom.withEquality(
    (left: RecentThreadShortcut | null, right: RecentThreadShortcut | null) =>
      left === right ||
      (left !== null &&
        right !== null &&
        left.environmentId === right.environmentId &&
        left.threadId === right.threadId &&
        left.title === right.title),
  ),
);

/** Wired to the root navigation container's state changes. */
export function recordAppShortcutNavigationState(state: NavigationState): void {
  // Launcher shortcuts are Android-only; iOS never subscribes to thread shells.
  if (Platform.OS !== "android") return;
  const next = activeThreadRef(state);
  const current = appAtomRegistry.get(activeThreadRefAtom);
  if (next?.environmentId === current?.environmentId && next?.threadId === current?.threadId) {
    return;
  }
  appAtomRegistry.set(activeThreadRefAtom, next);
}

/**
 * App-lifetime quick actions. `navigate` must queue until navigation is ready:
 * a cold-start shortcut arrives as the launch action, and pushing it over the
 * initial Home route makes back return home instead of exiting the app.
 */
export function installAppShortcuts(navigate: (href: string) => void): () => void {
  let disposed = false;
  let initialNavigationSuperseded = false;
  const initialHref = QuickActions.initial ? shortcutHref(QuickActions.initial) : null;
  if (initialHref !== null) {
    // Wait for root navigation readiness so Android's ReactContext has an attached currentActivity.
    whenRootNavigationReady(() => {
      if (disposed) return;
      void consumeAndroidLaunchIntent("shortcut")
        .then((shouldNavigate) => {
          if (!disposed && !initialNavigationSuperseded && shouldNavigate) {
            navigate(initialHref);
          }
        })
        .catch((error: unknown) => {
          console.warn("[app-shortcuts] failed to consume launch shortcut intent", error);
          if (!disposed && !initialNavigationSuperseded) navigate(initialHref);
        });
    });
  }
  const subscription = QuickActions.addListener((action) => {
    const href = shortcutHref(action);
    if (href !== null) {
      initialNavigationSuperseded = true;
      navigate(href);
    }
  });
  if (Platform.OS !== "android") {
    return () => {
      disposed = true;
      subscription.remove();
    };
  }

  let recents: ReturnType<typeof createRecentThreadShortcuts> | null = null;
  let unsubscribe: (() => void) | null = null;
  let unsubscribeCatalog: (() => void) | null = null;
  // Cold-start shortcut launch handling runs eagerly above; recent-thread publishing waits
  // until the app is idle after launch so it does not compete for SQLite or main-thread binder work.
  void whenLaunchIdle().then(() => {
    if (disposed) return;
    recents = createRecentThreadShortcuts({
      load: loadRecentThreadShortcuts,
      save: saveRecentThreadShortcuts,
      publish: async (list) =>
        QuickActions.setItems(buildShortcutActions(list, await getMessages())),
    });
    installedRecents = recents;
    unsubscribe = appAtomRegistry.subscribe(
      activeThreadShortcutAtom,
      (active) => recents?.recordActiveThread(active),
      { immediate: true },
    );
    unsubscribeCatalog = appAtomRegistry.subscribe(
      environmentCatalog.catalogValueAtom,
      (catalog) => {
        if (catalog.isReady) recents?.retainEnvironments(new Set(catalog.entries.keys()));
      },
      { immediate: true },
    );
  });
  return () => {
    disposed = true;
    if (recents !== null && installedRecents === recents) installedRecents = null;
    subscription.remove();
    unsubscribe?.();
    unsubscribeCatalog?.();
  };
}
