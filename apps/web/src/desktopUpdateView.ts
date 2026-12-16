import { RunId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  getAppModalReturnHref,
  isAppModalPage,
  isShellLessPage,
} from "./components/sidebar/mainAppLocation";
import type { ComposerHandleRef } from "./composerHandleContext";
import {
  readTimelinePosition,
  rememberTimelinePosition,
} from "./components/chat/timelineScrollAnchoring";
import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "./hooks/useLocalStorage";

const storageKey = "t3code:desktop-update-view";
const UpdateView = Schema.Struct({
  version: Schema.String,
  savedAt: Schema.Finite,
  path: Schema.String,
  thread: Schema.optional(
    Schema.Struct({
      key: Schema.String,
      cursor: Schema.optional(Schema.Int),
      position: Schema.optional(
        Schema.Struct({
          rowId: Schema.String,
          entryId: Schema.optional(Schema.String),
          runId: Schema.optional(RunId),
          offsetWithinRow: Schema.Finite,
          scrollOffset: Schema.Finite,
          atEnd: Schema.Boolean,
        }),
      ),
    }),
  ),
});

type HistoryTarget = (ordinal: number) => { entryId: string; runId: RunId | null } | undefined;
let mainThread:
  | { key: string; composer: ComposerHandleRef; historyTarget: HistoryTarget }
  | undefined;
let restoredThread: (typeof UpdateView.Type)["thread"];

export function trackUpdateThread(
  key: string,
  composer: ComposerHandleRef,
  historyTarget: HistoryTarget,
) {
  mainThread = { key, composer, historyTarget };
  return () => {
    if (mainThread?.composer === composer) mainThread = undefined;
  };
}

export function isRestoringUpdateThread(key: string) {
  return restoredThread?.key === key;
}

export function takeUpdateCursor(key: string) {
  const thread = restoredThread;
  restoredThread = undefined;
  return thread?.key === key ? thread.cursor : undefined;
}

// Only app pages. Never carry a pairing link, auth callback or prompt-link payload across launches.
function canRestore(path: string) {
  return (
    path.startsWith("/") &&
    !path.startsWith("//") &&
    !/[?#\\]/u.test(path) &&
    !isShellLessPage(path.replace(/\/$/u, ""))
  );
}

export function saveDesktopUpdateView(version: string | null) {
  if (version === null) return clearDesktopUpdateView();
  try {
    const current = window.location.hash.slice(1).split(/[?#]/u)[0];
    const path =
      current && isAppModalPage(current) ? getAppModalReturnHref()?.split(/[?#]/u)[0] : current;
    if (!path || !canRestore(path)) return;
    const position = mainThread && readTimelinePosition(mainThread.key);
    const target =
      position && !position.atEnd && position.historyOrdinal !== undefined
        ? mainThread?.historyTarget(position.historyOrdinal)
        : undefined;
    const thread = mainThread && {
      key: mainThread.key,
      cursor: mainThread.composer.current?.readSnapshot().cursor,
      position:
        position && target
          ? { ...position, entryId: target.entryId, runId: target.runId ?? undefined }
          : position,
    };
    setLocalStorageItem(storageKey, { version, savedAt: Date.now(), path, thread }, UpdateView);
  } catch {
    // Storage may be unavailable. The update must still run.
  }
}

function clearDesktopUpdateView() {
  try {
    removeLocalStorageItem(storageKey);
  } catch {
    // The version check also prevents a failed install from restoring on an ordinary launch.
  }
}

export function restoreDesktopUpdateView(version: string) {
  try {
    const saved = getLocalStorageItem(storageKey, UpdateView);
    if (!saved) return;
    clearDesktopUpdateView();
    if (saved.version !== version || window.location.hash || window.location.search) return;
    const age = Date.now() - saved.savedAt;
    if (age < 0 || age > 10 * 60_000 || !canRestore(saved.path)) return;
    window.history.replaceState(window.history.state, "", `#${saved.path}`);
    restoredThread = saved.thread;
    if (saved.thread?.position) {
      rememberTimelinePosition(
        saved.thread.key,
        { ...saved.thread.position, restoredAfterUpdate: true },
        false,
      );
    }
  } catch {
    // A damaged record must not block startup.
    clearDesktopUpdateView();
  }
}
