// @effect-diagnostics globalTimers:off - Initial shortcut sync defers past cold launch.
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { parseAppLink } from "../../navigation/appLinks.ts";
import { activeNavigationRouteAtom, openAppLink } from "../../navigation/rootNavigation.ts";
import { t3Platform } from "../../platform/native.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import {
  buildAppShortcutItems,
  createRecentThreadShortcuts,
  shortcutHref,
  type RecentThreadShortcut,
} from "./appShortcuts.ts";

const SHORTCUTS_FILE = "recent-thread-shortcuts.json";
const INITIAL_SHORTCUT_SYNC_DELAY_MS = 800;

const RecentThreadShortcutSchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
const ShortcutsFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  recents: Schema.Array(RecentThreadShortcutSchema),
});
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(ShortcutsFileSchema));
const encodeFile = Schema.encodeSync(Schema.fromJsonString(ShortcutsFileSchema));

async function loadRecentThreadShortcuts(): Promise<ReadonlyArray<RecentThreadShortcut>> {
  const raw = await t3Platform().readCacheFile(SHORTCUTS_FILE);
  if (raw === undefined) return [];
  const parsed = decodeFile(raw);
  return parsed._tag === "Some" ? parsed.value.recents : [];
}

async function saveRecentThreadShortcuts(
  recents: ReadonlyArray<RecentThreadShortcut>,
): Promise<void> {
  await t3Platform().writeCacheFile(SHORTCUTS_FILE, encodeFile({ version: 1, recents }));
}

let installedRecents: ReturnType<typeof createRecentThreadShortcuts> | null = null;

/** Republishes current quick actions so localized titles follow the UI language. */
export function republishAppShortcuts(): void {
  installedRecents?.republish();
}

const activeThreadShortcutAtom = Atom.make((get): RecentThreadShortcut | null => {
  const activeRoute = get(activeNavigationRouteAtom);
  if (activeRoute.name !== "Thread" || activeRoute.threadRef === null) return null;
  const ref = activeRoute.threadRef;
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

/**
 * Installs app-lifetime quick action handling (cold & warm start) and deferred dynamic shortcut
 * publishing for both iOS and Android.
 */
export function installAppShortcuts(): () => void {
  const platform = t3Platform();
  try {
    platform.setAppShortcutListener((rawHref) => {
      const href = shortcutHref(rawHref);
      if (href === null) return;
      const link = parseAppLink(href);
      if (link !== null) openAppLink(link);
    });
  } catch {}

  let unsubscribeThread: (() => void) | null = null;
  let unsubscribeCatalog: (() => void) | null = null;
  let recents: ReturnType<typeof createRecentThreadShortcuts> | null = null;

  // Defer reading persisted recents & publishing shortcuts past cold launch.
  const initTimer = setTimeout(() => {
    recents = createRecentThreadShortcuts({
      load: loadRecentThreadShortcuts,
      save: saveRecentThreadShortcuts,
      publish: (list) => {
        try {
          platform.setAppShortcuts(buildAppShortcutItems(list));
        } catch {}
      },
    });
    installedRecents = recents;
    unsubscribeThread = appAtomRegistry.subscribe(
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
  }, INITIAL_SHORTCUT_SYNC_DELAY_MS);

  return () => {
    clearTimeout(initTimer);
    if (installedRecents === recents) installedRecents = null;
    unsubscribeThread?.();
    unsubscribeCatalog?.();
    try {
      platform.setAppShortcutListener(undefined);
    } catch {}
  };
}
