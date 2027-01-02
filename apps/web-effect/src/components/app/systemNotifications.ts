import { isWindowsPlatform } from "@t3tools/client-runtime/state/projects";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { NotificationMode } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopBridge,
  DesktopThreadNotification,
  DesktopThreadNotificationTarget,
} from "@t3tools/contracts/ipc";
import { DesktopBridgeRef, desktopBridge } from "../../lib/desktop.ts";
import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";

// apps/web's threadNotifications.ts: browser notifications, their favicon badge and the alert
// sounds. They are page-wide browser state, held by one `SystemNotifications` service.

export const hasNotificationSound = (mode: NotificationMode) =>
  mode === "sound" || mode === "notifications-and-sound";

export const hasDesktopNotifications = (mode: NotificationMode) =>
  mode === "notifications" || mode === "notifications-and-sound";

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: string, threadId: string): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

/** `bridge` is the desktop's, which shows the badge on the dock or taskbar; none in a browser. */
export function makeSystemNotifications(bridge: DesktopBridge | undefined = desktopBridge) {
  let originalFavicon: HTMLLinkElement | undefined;
  let badgeFavicon: HTMLLinkElement | undefined;

  function badgeImage(count: number): string | null {
    // Stories drive the app without a page to draw on.
    if (typeof document === "undefined") return null;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "#e5484d";
    context.beginPath();
    context.arc(32, 32, 28, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = "white";
    context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(count > 9 ? "9+" : String(count), 32, 34);
    return canvas.toDataURL("image/png");
  }

  /**
   * The unread count on the tab's favicon; 0 puts the page's own icon back. The desktop app
   * shows it on the dock or taskbar instead, where only Windows needs the drawn image.
   */
  function setNotificationBadge(count: number) {
    if (bridge !== undefined) {
      const image = count > 0 && bridge.getClientPlatform() === "win32" ? badgeImage(count) : null;
      void bridge.setNotificationBadge({ count, image }).catch(() => undefined);
      return;
    }
    if (count > 0) {
      const image = badgeImage(count);
      if (image === null) return;
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }

  /**
   * A shown notification. On Windows desktop it lives in the main process, with its `nativeId`,
   * its thread, and when that thread was last visited as it showed.
   */
  type PendingNotification = Pick<Notification, "close"> & {
    readonly nativeId?: string;
    readonly thread?: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    readonly visitedAtMs?: number;
  };
  const pending = new Map<string, PendingNotification>();
  /** The shown notifications the badge still counts; on macOS focus clears it, not them. */
  const badged = new Set<string>();
  const macDesktop = bridge?.getClientPlatform() === "darwin";
  let notificationSequence = 0;

  function forgetNotification(tag: string, notification: PendingNotification) {
    if (pending.get(tag) !== notification) return;
    pending.delete(tag);
    if (badged.delete(tag)) setNotificationBadge(badged.size);
  }

  function clearBadge() {
    badged.clear();
    setNotificationBadge(0);
  }

  /** Closes every shown notification and clears the badge. */
  function clearPendingNotifications() {
    for (const notification of pending.values()) notification.close();
    pending.clear();
    clearBadge();
  }

  /**
   * Returning to the window reads what the notifications said. macOS can focus T3 before
   * Notification Center finishes delivery, and withdrawing one then leaves an empty banner with no
   * click target, so there only the badge clears and the user opens or dismisses them.
   */
  function clearOnFocus() {
    if (macDesktop) clearBadge();
    else clearPendingNotifications();
  }

  /**
   * Closes a thread's notification: once that thread is open, or once another client read it
   * (`read`). On macOS an open thread keeps one focus left on screen, and refocusing the open
   * thread, which also marks it read, keeps it too.
   */
  function closeThreadNotification(
    tag: string,
    reason: { readonly _tag: "opened" } | { readonly _tag: "read"; readonly shownHere: boolean },
  ) {
    const notification = pending.get(tag);
    if (notification === undefined) return;
    if (macDesktop) {
      if (reason._tag === "opened" && badged.has(tag)) return;
      if (reason._tag === "read" && reason.shownHere) return;
    }
    notification.close();
    forgetNotification(tag, notification);
  }

  /** Whether the page is out of view, where a toast would go unseen. */
  const pageInBackground = () => document.visibilityState !== "visible" || !document.hasFocus();

  // Electron on Windows drops clicks on a web notification that timed out, so the desktop shows
  // thread notifications itself there, and says when one is clicked.
  const native = bridge?.getClientPlatform() === "win32" ? bridge.threadNotifications : undefined;
  const activationListeners = new Set<
    (target: Omit<DesktopThreadNotificationTarget, "id">) => void
  >();
  const activate = (target: Omit<DesktopThreadNotificationTarget, "id">) => {
    for (const listener of activationListeners) listener(target);
  };
  const track = (tag: string, notification: PendingNotification) => {
    pending.get(tag)?.close();
    pending.set(tag, notification);
    badged.add(tag);
  };
  const nativeHandle = (
    shown: Pick<DesktopThreadNotification, "id" | "environmentId" | "threadId" | "visitedAtMs">,
  ): PendingNotification => ({
    nativeId: shown.id,
    thread: { environmentId: shown.environmentId, threadId: shown.threadId },
    visitedAtMs: shown.visitedAtMs ?? Number.NEGATIVE_INFINITY,
    close: () => void native?.close(shown.id).catch(() => undefined),
  });
  const restoreListeners = new Set<() => void>();

  /**
   * apps/web's reconcileNativeNotifications: each desktop notification for one of `environments`
   * stays only while `threads` lists its thread (listed, in the sidebar's scope) unvisited since it
   * showed. Notifications restored after a restart are matched to their threads here.
   */
  function reconcileNative(
    environments: ReadonlyArray<EnvironmentId>,
    threads: ReadonlyMap<string, number>,
  ) {
    for (const [tag, notification] of pending) {
      const thread = notification.thread;
      if (notification.nativeId === undefined || thread === undefined) continue;
      if (!environments.includes(thread.environmentId)) continue;
      const visited = threads.get(threadKey(thread));
      if (visited !== undefined && visited <= (notification.visitedAtMs ?? -Infinity)) continue;
      notification.close();
      pending.delete(tag);
      badged.delete(tag);
    }
    setNotificationBadge(badged.size);
  }

  /**
   * apps/web's pruneRemovedEnvironments: a notification for a thread on none of the `active`
   * environments closes. A Windows desktop one restored after a restart may precede its
   * environment's discovery, so it closes only once that environment was seen and then `removed`.
   */
  function pruneEnvironments(
    active: ReadonlyArray<EnvironmentId>,
    removed: ReadonlyArray<EnvironmentId>,
  ) {
    const count = badged.size;
    for (const [tag, notification] of pending) {
      const environmentId = notification.thread?.environmentId;
      if (environmentId === undefined || active.includes(environmentId)) continue;
      if (notification.nativeId !== undefined && !removed.includes(environmentId)) continue;
      notification.close();
      pending.delete(tag);
      badged.delete(tag);
    }
    if (count !== badged.size) setNotificationBadge(badged.size);
  }

  /**
   * Shows a browser notification while the page is in the background and permission is granted;
   * `onClick` runs when the user clicks it. Returns false when nothing was shown. A new one for
   * the same `tag` replaces the last.
   */
  function showSystemNotification(input: {
    readonly title: string;
    readonly body: string;
    readonly tag: string;
    readonly thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    readonly sideChatOf?: ThreadId | undefined;
    /** When the thread was last visited, so a later visit elsewhere reads the notification. */
    readonly visitedAt?: string | undefined;
    /** Keeps the toast up until clicked, where Windows would move it unclickable into its center. */
    readonly sticky: boolean;
    readonly onClick: () => void;
    readonly onClose: () => void;
  }): "shown" | "native" | "none" {
    if (!pageInBackground()) return "none";
    if (native === undefined) return showBrowserNotification(input) ? "shown" : "none";
    const shown: DesktopThreadNotification = {
      id: SecureRandom.uuidV4Unsafe(),
      environmentId: input.thread.environmentId,
      threadId: input.thread.threadId,
      sideChatParentId: input.sideChatOf ?? null,
      visitedAtMs: input.visitedAt ? Date.parse(input.visitedAt) : null,
      completion: input.sticky,
      tag: input.tag,
      title: input.title.slice(0, 128),
      body: input.body.slice(0, 1024),
    };
    track(input.tag, nativeHandle(shown));
    setNotificationBadge(badged.size);
    void native
      .show(shown)
      .then((accepted) => {
        if (!accepted) fallback(shown);
      })
      .catch(() => fallback(shown));
    return "native";
  }

  /** A native notification Windows could not show becomes a browser one, if it is still due. */
  function fallback(shown: DesktopThreadNotification) {
    const current = pending.get(shown.tag);
    if (current?.nativeId !== shown.id) return;
    forgetNotification(shown.tag, current);
    const target = {
      environmentId: shown.environmentId,
      threadId: shown.threadId,
      sideChatParentId: shown.sideChatParentId,
    };
    showBrowserNotification({
      title: shown.title,
      body: shown.body,
      tag: shown.tag,
      thread: { environmentId: shown.environmentId, threadId: shown.threadId },
      sticky: shown.completion,
      onClick: () => activate(target),
      onClose: () => {},
    });
  }

  const stopNativeEvents = native?.onEvent((event) => {
    if (event.type === "failed") return fallback(event.notification);
    if (event.type === "restore") {
      // Shown before this page loaded. They count once the saved settings say notifications
      // are on and their threads are matched (`reconcileNative`); off, they close.
      for (const input of event.notifications) {
        if (!pending.has(input.tag)) track(input.tag, nativeHandle(input));
      }
      for (const listener of restoreListeners) listener();
      return;
    }
    const { id, ...target } = event.target;
    const tag = threadNotificationTag(target.environmentId, target.threadId);
    const current = pending.get(tag);
    if (current?.nativeId === id) forgetNotification(tag, current);
    void bridge?.revealWindow().catch(() => undefined);
    activate(target);
    // apps/web closes it once the thread is on screen: until then, the desktop opens the thread
    // again if this renderer crashes. The thread opens from the activation, so two frames on.
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => void native?.close(id).catch(() => undefined)),
    );
  });
  void native?.setReady(true).catch(() => undefined);

  function showBrowserNotification(input: {
    readonly title: string;
    readonly body: string;
    readonly tag: string;
    readonly thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    readonly sticky: boolean;
    readonly onClick: () => void;
    readonly onClose: () => void;
  }): boolean {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
    const windows = isWindowsPlatform(navigator.platform);
    try {
      const notification = new Notification(input.title, {
        body: input.body,
        // Windows closes a toast that reuses a tag as soon as it shows, so its click never fires,
        // and on macOS closing the previous banner must not withdraw its replacement with the
        // same native ID; the previous one is closed below instead.
        tag: windows || macDesktop ? `${input.tag}-${(notificationSequence += 1)}` : input.tag,
        silent: true,
        requireInteraction: input.sticky && windows,
      });
      const shown: PendingNotification = {
        close: () => notification.close(),
        thread: input.thread,
      };
      track(input.tag, shown);
      setNotificationBadge(badged.size);
      notification.addEventListener("click", () => {
        notification.close();
        forgetNotification(input.tag, shown);
        window.focus();
        // Renderer focus cannot raise an Electron window; the desktop spends the click's activation.
        void bridge?.revealWindow().catch(() => undefined);
        input.onClick();
      });
      notification.addEventListener("close", () => {
        forgetNotification(input.tag, shown);
        input.onClose();
      });
      return true;
    } catch {
      // Some browsers throw outside a service worker; the toast and sound still run.
      return false;
    }
  }

  let audioContext: AudioContext | undefined;
  let preloaded = false;
  const buffers = new Map<string, Promise<AudioBuffer>>();
  /** When each sound's current playback ends, on the audio context's clock. */
  const playingUntil = new Map<string, number>();

  function loadNotificationBuffer(url: string): Promise<AudioBuffer> {
    let buffer = buffers.get(url);
    if (!buffer) {
      buffer = fetch(url)
        .then((response) => response.arrayBuffer())
        .then((data) =>
          (audioContext ?? new OfflineAudioContext(1, 1, 48_000)).decodeAudioData(data),
        )
        .catch((error: unknown) => {
          buffers.delete(url);
          throw error;
        });
      buffers.set(url, buffer);
    }
    return buffer;
  }

  /** Called from a gesture so browsers allow later background playback. */
  function unlockNotificationAudio() {
    // Firefox's dom.webaudio.enabled=false removes AudioContext; the setting change that called
    // this must still save (apps/web).
    if (typeof AudioContext === "undefined") return;
    // Chromium's audio process starts with the first AudioContext and stays until the app quits, so
    // desktop, which needs no gesture, waits for the first alert.
    if (bridge === undefined) {
      audioContext ??= new AudioContext();
      void audioContext.resume().catch(() => undefined);
    }
    if (preloaded) return;
    preloaded = true;
    // Fetch and decode during interaction so the first alert is ready when the thread finishes.
    for (const url of [completionUrl, inputUrl]) {
      void loadNotificationBuffer(url).catch(() => undefined);
    }
  }

  async function playNotificationSound(kind: "completion" | "input") {
    if (typeof AudioContext === "undefined") return;
    if (bridge === undefined && audioContext?.state !== "running") return;
    const url = kind === "completion" ? completionUrl : inputUrl;
    try {
      const decoded = await loadNotificationBuffer(url);
      const context = (audioContext ??= new AudioContext());
      if (bridge !== undefined) await context.resume();
      if (context.state !== "running") return;
      // Coalesce same-sound bursts after decode to avoid clipping; input and completion alerts keep separate slots.
      if (context.currentTime < (playingUntil.get(url) ?? 0)) return;
      const source = context.createBufferSource();
      source.buffer = decoded;
      source.connect(context.destination);
      source.start();
      playingUntil.set(url, context.currentTime + decoded.duration);
    } catch {
      // A failed load is retried on the next alert.
    }
  }

  return {
    clearPending: Effect.sync(clearPendingNotifications),
    /** Stops hearing the desktop's notifications, as the page goes. */
    release: Effect.sync(() => {
      stopNativeEvents?.();
      void native?.setReady(false).catch(() => undefined);
    }),
    /** Windows desktop notifications clicked, also ones shown before this page loaded. */
    activations: Stream.callback<Omit<DesktopThreadNotificationTarget, "id">>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (target: Omit<DesktopThreadNotificationTarget, "id">) =>
            Queue.offerUnsafe(queue, target);
          activationListeners.add(listener);
          return listener;
        }),
        (listener) => Effect.sync(() => activationListeners.delete(listener)),
      ),
    ),
    /**
     * Ticks when the desktop restores notifications shown before this page loaded, and once at
     * the start when it already has, so they can be matched to their threads.
     */
    restored: Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = () => void Queue.offerUnsafe(queue, undefined);
          restoreListeners.add(listener);
          if ([...pending.values()].some((notification) => notification.nativeId !== undefined)) {
            listener();
          }
          return listener;
        }),
        (listener) => Effect.sync(() => restoreListeners.delete(listener)),
      ),
    ),
    reconcileNative: (
      environments: ReadonlyArray<EnvironmentId>,
      threads: ReadonlyMap<string, number>,
    ) => Effect.sync(() => reconcileNative(environments, threads)),
    pruneEnvironments: (
      active: ReadonlyArray<EnvironmentId>,
      removed: ReadonlyArray<EnvironmentId>,
    ) => Effect.sync(() => pruneEnvironments(active, removed)),
    clearOnFocus: Effect.sync(clearOnFocus),
    closeThread: (tag: string, reason: Parameters<typeof closeThreadNotification>[1]) =>
      Effect.sync(() => closeThreadNotification(tag, reason)),
    /** Whether the page is out of view, where a toast would go unseen. */
    inBackground: Effect.sync(pageInBackground),
    /** Shows a notification; its callbacks run on click and close. False when none showed. */
    show: showSystemNotification,
    unlockAudio: Effect.sync(unlockNotificationAudio),
    playSound: (kind: "completion" | "input") =>
      Effect.sync(() => void playNotificationSound(kind)),
  };
}

/** The page's notifications, badge and alert sounds; closed and cleared when released. */
export class SystemNotifications extends Context.Service<
  SystemNotifications,
  ReturnType<typeof makeSystemNotifications>
>()("@t3tools/web-effect/components/app/systemNotifications") {
  static readonly layer = Layer.effect(
    SystemNotifications,
    Effect.acquireRelease(
      Effect.map(Effect.service(DesktopBridgeRef), (bridge) => makeSystemNotifications(bridge)),
      (service) => Effect.andThen(service.clearPending, service.release),
    ),
  );
}
