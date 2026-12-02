import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type ContextMenuItem,
  isAnychatThread,
  type ScopedThreadRef,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  DISPLAY_MODES,
  type DisplayMode,
  NORMAL_DISPLAY_MODE,
  resolveDisplayMode,
} from "@t3tools/shared/displayModes";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";
import { use } from "react";

import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { TimelineEntry } from "../../session-logic";
import { type AnychatSource, anychatTimeline } from "../anychat/anychatSource";
import { useQuietThreadShell } from "../../state/entities";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { readEnvironmentScope } from "../../state/session";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { useAtomCommand } from "../../state/use-atom-command";
import { SubThreadViewContext } from "../subThreads/subThreadsState";
import { applyDisplayMode } from "./displayModeTimeline";

export type DisplayModeMenuId = "display-mode" | `display-mode:${string}`;

const noSettingsAtom = Atom.make<ServerSettings | null>(null);

/** Returns the thread's mode. A draft thread is Normal. */
export function useThreadDisplayMode(threadRef: ScopedThreadRef | null): DisplayMode {
  const settings = useAtomValue(
    threadRef === null
      ? noSettingsAtom
      : serverEnvironment.settingsValueAtom(threadRef.environmentId),
  );
  // An anychat Chat thread has no Replies, whatever mode its settings still store.
  const anychat = isAnychatThread(useQuietThreadShell(threadRef)?.source);
  return threadRef === null || anychat
    ? NORMAL_DISPLAY_MODE
    : resolveDisplayMode(settings?.threadDisplayModes[threadRef.threadId]);
}

const MODE_SURFACE_KINDS = ["replies"] as const;
export type ModeSurfaceKind = (typeof MODE_SURFACE_KINDS)[number];

/** The right-panel tabs that `mode` has, in menu order. */
export const modeSurfaces = (mode: DisplayMode): ReadonlyArray<ModeSurfaceKind> =>
  mode.subThreads ? ["replies"] : [];

/**
 * Returns the rows that the thread's mode draws from `entries`. `repliesChosen` is true when the
 * mode itself picks which replies show, so the timeline must not hide any of them. When `anychat`
 * is provided, rows come from `anychatTimeline` instead. Inside a SubThreadViewContext, the rows
 * are that sub-thread's.
 */
export function useDisplayModeTimeline(
  threadRef: ScopedThreadRef | null,
  entries: ReadonlyArray<TimelineEntry>,
  activeThreadKey: string | null,
  anychat: AnychatSource | null = null,
): {
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly repliesChosen: boolean;
  /**
   * The key that the thread-switch cache keeps these rows under, one per mode, since modes load
   * different views. A sub-thread's view keeps none.
   */
  readonly rememberKey: string | null;
} {
  const mode = useThreadDisplayMode(threadRef);
  const subThread = use(SubThreadViewContext);
  if (anychat !== null) return anychatTimeline(anychat, entries, activeThreadKey);
  return {
    entries: applyDisplayMode(mode, entries, mode.subThreads ? subThread : null),
    repliesChosen: mode.subThreads,
    rememberKey:
      subThread === null && activeThreadKey !== null ? `${activeThreadKey}\u0000${mode.id}` : null,
  };
}

/** The thread's mode, read outside React. */
export const readThreadDisplayMode = (threadRef: ScopedThreadRef): DisplayMode =>
  isAnychatThread(
    appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(threadRef))?.source,
  )
    ? NORMAL_DISPLAY_MODE
    : resolveDisplayMode(
        appAtomRegistry.get(serverEnvironment.settingsValueAtom(threadRef.environmentId))
          ?.threadDisplayModes[threadRef.threadId],
      );

/** Returns the Display mode submenu when the server can store it. */
export function displayModeMenuItems(
  threadRef: ScopedThreadRef,
): ReadonlyArray<ContextMenuItem<DisplayModeMenuId>> {
  const capabilities = appAtomRegistry
    .get(environmentServerConfigsAtom)
    .get(threadRef.environmentId)?.environment.capabilities;
  return displayMenuItems({
    modes: capabilities?.threadDisplayModes === true,
    current: readThreadDisplayMode(threadRef),
    disabled: !readEnvironmentScope(threadRef.environmentId, AuthSettingsWriteScope),
  });
}

/**
 * The items `displayModeMenuItems` returns, for a server that can store `modes`. New Chat threads
 * use anychat, so only a thread already in the legacy Chat mode shows the submenu, to go back.
 */
export function displayMenuItems(input: {
  readonly modes: boolean;
  readonly current: DisplayMode;
  readonly disabled: boolean;
}): ReadonlyArray<ContextMenuItem<DisplayModeMenuId>> {
  const { current, disabled } = input;
  return input.modes && current !== NORMAL_DISPLAY_MODE
    ? [
        {
          id: "display-mode" as const,
          label: "Display mode",
          icon: "message-square",
          disabled,
          children: DISPLAY_MODES.map((mode) => ({
            id: `display-mode:${mode.id}` as const,
            label: mode.label,
            checked: mode === current,
          })),
        },
      ]
    : [];
}

type DisplayModeAction = Exclude<DisplayModeMenuId, "display-mode">;

const isDisplayModeAction = (action: string): action is DisplayModeAction =>
  action.startsWith("display-mode:");

/**
 * Returns the settings patch for a menu item, which writes only that item's key, or null when the
 * thread's stored mode id is already the one the item sets.
 */
export function displayModePatch(
  threadRef: ScopedThreadRef,
  action: DisplayModeAction,
  storedModeId: string | undefined,
): ServerSettingsPatch | null {
  const { threadId } = threadRef;
  const modeId = action.slice("display-mode:".length);
  // An older server can store a removed mode, which shows as Normal; choosing Normal clears it.
  if (modeId === (storedModeId ?? NORMAL_DISPLAY_MODE.id)) return null;
  return { threadDisplayModes: { [threadId]: modeId === NORMAL_DISPLAY_MODE.id ? null : modeId } };
}

/** Closes the thread's Replies tab when `mode` does not have it. */
export function closeModeSurfacesOutside(threadRef: ScopedThreadRef, mode: DisplayMode): void {
  const kept = modeSurfaces(mode);
  const store = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(store.byThreadKey, threadRef);
  for (const kind of MODE_SURFACE_KINDS) {
    if (!kept.includes(kind) && panel.surfaces.some((surface) => surface.kind === kind)) {
      store.closeSurface(threadRef, kind);
    }
  }
}

/**
 * Returns a menu handler. For a Display mode item, the handler saves what the item sets and
 * resolves to true, even when the save fails. For any other item, it resolves to false.
 */
export function useDisplayModeMenuAction() {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return async (threadRef: ScopedThreadRef, action: string): Promise<boolean> => {
    if (!isDisplayModeAction(action)) return false;
    const settings = appAtomRegistry.get(
      serverEnvironment.settingsValueAtom(threadRef.environmentId),
    );
    const patch = displayModePatch(
      threadRef,
      action,
      settings?.threadDisplayModes[threadRef.threadId],
    );
    if (patch === null) return true;
    const result = await updateSettings({
      environmentId: threadRef.environmentId,
      input: { patch },
    });
    if (result._tag === "Success") {
      closeModeSurfacesOutside(
        threadRef,
        resolveDisplayMode(result.value.threadDisplayModes[threadRef.threadId]),
      );
    }
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to change display mode",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
    return true;
  };
}
