import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isStudioAppId, type StudioAppId } from "@t3tools/contracts/studio";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";

import { isElectron } from "../../env";
import { randomUUID } from "../../lib/utils";
import { toastManager } from "../ui/toast";
import { isStudioWindowScope, studioWindowScope, useStudioStore } from "./studioStore";
import { withStudioWindowOwner, writeStudioWindowOwnership } from "./studioWindowOwner";

const STUDIO_WINDOW_PATH = "/studio";
const STUDIO_WINDOW_NAME_PREFIX = "thehub-studio:";
const STUDIO_WINDOW_FEATURES = "popup,width=1400,height=900";
/** Closed windows leave their app choice behind; keep only the most recent ones. */
const MAX_REMEMBERED_WINDOWS = 20;
const WINDOW_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/u;

export interface StudioWindowSearch {
  readonly environmentId: EnvironmentId;
  /** This window's own id: its Studio session scope is `studioWindowScope(windowId)`. */
  readonly windowId: string;
  readonly app?: StudioAppId;
  /** The opener thread's workspace root, where a new file's Save lands. */
  readonly cwd?: string;
}

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

export function studioWindowHref(input: {
  readonly environmentId: EnvironmentId;
  readonly windowId: string;
  readonly appId?: StudioAppId;
  readonly workspaceRoot?: string | null;
}): string {
  const params = new URLSearchParams({ environmentId: input.environmentId, w: input.windowId });
  if (input.appId !== undefined) params.set("app", input.appId);
  if (input.workspaceRoot) params.set("cwd", input.workspaceRoot);
  return `${STUDIO_WINDOW_PATH}?${params.toString()}`;
}

/** `null` when the window's URL names no environment or window, which the route treats as not found. */
export function parseStudioWindowSearch(
  search: Record<string, unknown>,
): StudioWindowSearch | null {
  const environmentId = Option.getOrNull(decodeEnvironmentId(search.environmentId));
  const windowId = search.w;
  if (environmentId === null || typeof windowId !== "string" || !WINDOW_ID_PATTERN.test(windowId))
    return null;
  return {
    environmentId,
    windowId,
    ...(isStudioAppId(search.app) ? { app: search.app } : {}),
    ...(typeof search.cwd === "string" && search.cwd !== "" ? { cwd: search.cwd } : {}),
  };
}

/** A new window's id and its window name; every name is used once. */
export function newStudioWindowTarget(): { readonly windowId: string; readonly name: string } {
  const windowId = randomUUID();
  return { windowId, name: `${STUDIO_WINDOW_NAME_PREFIX}${windowId}` };
}

/** Drops the oldest dedicated windows' sessions past the cap; thread sessions are kept. */
export function pruneStudioWindowSessions<T>(
  sessions: Readonly<Record<string, T>>,
  keep = MAX_REMEMBERED_WINDOWS,
): Readonly<Record<string, T>> {
  const windowScopes = Object.keys(sessions).filter(isStudioWindowScope);
  if (windowScopes.length <= keep) return sessions;
  const dropped = new Set(windowScopes.slice(0, windowScopes.length - keep));
  return Object.fromEntries(Object.entries(sessions).filter(([scope]) => !dropped.has(scope)));
}

// The `allowStudioWindow` IPC lands in the desktop shell separately; older shells lack it.
interface StudioWindowBridge {
  readonly allowStudioWindow?: (name: string) => Promise<void>;
}

/** Opens a new Studio window; each call opens another, with its own app and session. */
export function openStudioWindow(input: {
  readonly environmentId: EnvironmentId;
  readonly appId?: StudioAppId;
  /** The opener thread's workspace root, so the window can save new files there. */
  readonly workspaceRoot?: string | null;
  /** The thread whose Studio opened the window; it owns the window, so its agents drive it. */
  readonly owner?: ThreadId | null;
}): void {
  const { windowId, name } = newStudioWindowTarget();
  if (input.owner) {
    writeStudioWindowOwnership(windowId, input.environmentId, withStudioWindowOwner(input.owner));
  }
  const store = useStudioStore.getState();
  if (input.appId !== undefined) store.selectApp(studioWindowScope(windowId), input.appId);
  useStudioStore.setState((state) => ({ sessions: pruneStudioWindowSessions(state.sessions) }));
  // Desktop routes with hash history, so there the route goes after `#`.
  const path = studioWindowHref({ ...input, windowId });
  const href = new URL(isElectron ? `#${path}` : path, window.location.href).href;
  if (!isElectron) {
    // Synchronous, so the browser still counts the click as the reason for the pop-up.
    showWindowOrBlockedToast(window.open(href, name, STUDIO_WINDOW_FEATURES));
    return;
  }
  const bridge = window.desktopBridge as StudioWindowBridge | undefined;
  void (async () => {
    // A one-shot ticket for this name; the window open below consumes it.
    await bridge?.allowStudioWindow?.(name);
    showWindowOrBlockedToast(window.open(href, name, STUDIO_WINDOW_FEATURES));
  })();
}

function showWindowOrBlockedToast(opened: Window | null) {
  if (opened !== null) return;
  void getMessages().then((m) => {
    toastManager.add({
      type: "error",
      title: m(msg("Allow pop-ups to open Studio in its own window.")),
    });
  });
}
