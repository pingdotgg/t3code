import { msg } from "gt-react";
import { m } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, type OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  isWindowsNotificationClient,
  playNotificationSound,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
  WINDOWS_THREAD_NOTIFICATION_ACTIVATE_MESSAGE,
  WINDOWS_THREAD_NOTIFICATION_SW_PATH,
  WINDOWS_THREAD_NOTIFICATION_TAG,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  buildDesktopThreadNotification,
  createThreadNotificationGate,
  createWindowsThreadNotificationTracker,
  isSnoozedForNotification,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { toastManager } from "./ui/toast";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadListStatus;
}

type ToastId = ReturnType<typeof toastManager.add>;

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

interface WindowsNotificationAction {
  readonly action: string;
  readonly title: string;
}

interface WindowsNotificationOptions extends NotificationOptions {
  readonly renotify?: boolean;
}

interface WindowsServiceWorkerNotificationOptions extends WindowsNotificationOptions {
  readonly actions?: ReadonlyArray<WindowsNotificationAction>;
}

interface WindowsServiceWorkerNotificationTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly clearGeneration: number;
}

function hasActiveServiceWorker(registration: ServiceWorkerRegistration): boolean {
  return Boolean(registration.active && registration.active.state !== "redundant");
}

async function waitForActiveServiceWorker(
  registration: ServiceWorkerRegistration,
  readyPromise: Promise<ServiceWorkerRegistration> | undefined,
): Promise<ServiceWorkerRegistration | null> {
  if (hasActiveServiceWorker(registration)) {
    return registration;
  }
  const worker = registration.installing ?? registration.waiting;
  if (!worker) return null;
  if (worker.state === "activated") return registration;
  if (worker.state === "redundant") {
    return hasActiveServiceWorker(registration) ? registration : null;
  }
  return await new Promise<ServiceWorkerRegistration | null>((resolve) => {
    let settled = false;
    const finish = (result: ServiceWorkerRegistration | null) => {
      if (settled) return;
      settled = true;
      worker.removeEventListener("statechange", onStateChange);
      resolve(result);
    };
    const onStateChange = () => {
      if (worker.state === "activated") {
        finish(registration);
      } else if (worker.state === "redundant") {
        finish(hasActiveServiceWorker(registration) ? registration : null);
      }
    };
    worker.addEventListener("statechange", onStateChange);
    if (readyPromise) {
      void readyPromise.then(
        (ready) => {
          if (hasActiveServiceWorker(ready)) {
            finish(ready);
          }
        },
        () => undefined,
      );
    }
  });
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    { environmentId: EnvironmentId; threadId: ThreadId; notification: Notification }
  >();
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  const windowsTracker = createWindowsThreadNotificationTracker();
  let disposed = false;
  let windowsShowGeneration = 0;
  let windowsClearGeneration = 0;
  let activeWindowsWebNotification: {
    readonly notification: Notification;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null = null;
  let windowsSwRegistration: ServiceWorkerRegistration | null = null;
  let windowsSwRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
  let windowsSwSupportsActions = true;
  let windowsSwTarget: WindowsServiceWorkerNotificationTarget | null = null;
  let windowsSwOperation = Promise.resolve();

  const getServiceWorkerContainer = (): ServiceWorkerContainer | null => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
    const container = navigator.serviceWorker as ServiceWorkerContainer | undefined;
    return typeof container?.register === "function" ? container : null;
  };
  const isStandaloneWindowsBrowser = () =>
    isWindowsNotificationClient() && !window.desktopBridge?.showThreadNotification;

  const ensureWindowsSwRegistration = (): Promise<ServiceWorkerRegistration | null> => {
    if (!isStandaloneWindowsBrowser() || !window.isSecureContext) {
      return Promise.resolve(null);
    }
    const serviceWorker = getServiceWorkerContainer();
    if (!serviceWorker) return Promise.resolve(null);
    if (windowsSwRegistration) {
      if (hasActiveServiceWorker(windowsSwRegistration)) {
        return Promise.resolve(windowsSwRegistration);
      }
      windowsSwRegistration = null;
      windowsSwRegistrationPromise = null;
    }
    if (windowsSwRegistrationPromise) return windowsSwRegistrationPromise;
    const pendingRegistration = Promise.resolve()
      .then(() => serviceWorker.register(WINDOWS_THREAD_NOTIFICATION_SW_PATH, { scope: "/" }))
      .then((registration) => waitForActiveServiceWorker(registration, serviceWorker.ready))
      .then((activeRegistration) => {
        if (activeRegistration) {
          windowsSwRegistration = activeRegistration;
          return activeRegistration;
        }
        if (windowsSwRegistrationPromise === pendingRegistration) {
          windowsSwRegistrationPromise = null;
        }
        return null;
      })
      .catch(() => {
        if (windowsSwRegistrationPromise === pendingRegistration) {
          windowsSwRegistrationPromise = null;
        }
        return null;
      });
    windowsSwRegistrationPromise = pendingRegistration;
    return pendingRegistration;
  };

  const enqueueWindowsSwOperation = (operation: () => Promise<void>): void => {
    windowsSwOperation = windowsSwOperation.then(operation).catch(() => undefined);
  };

  // Chromium reuses persistent notification IDs by tag, so an old close can affect a replacement.
  const closeWindowsSwNotifications = async (registration: ServiceWorkerRegistration) => {
    if (typeof registration.getNotifications !== "function") return;
    const notifications = await registration.getNotifications({
      tag: WINDOWS_THREAD_NOTIFICATION_TAG,
    });
    for (const notification of notifications) notification.close();
  };

  const closeWindowsBrowserSwBanners = (): void => {
    const registrationPromise = windowsSwRegistration
      ? Promise.resolve(windowsSwRegistration)
      : windowsSwRegistrationPromise;
    if (!registrationPromise) return;
    enqueueWindowsSwOperation(async () => {
      const registration = await registrationPromise;
      if (!registration) return;
      if (windowsSwTarget !== null && canKeepWindowsSwNotification(windowsSwTarget)) return;
      await closeWindowsSwNotifications(registration);
    });
  };

  const dismissWindowsBanners = (reason: "focus" | "dismiss") => {
    if (activeWindowsWebNotification !== null) {
      activeWindowsWebNotification.notification.close();
      activeWindowsWebNotification = null;
    }
    closeWindowsBrowserSwBanners();
    if (isWindowsNotificationClient()) {
      void window.desktopBridge?.dismissThreadNotification?.({ reason }).catch(() => undefined);
    }
  };

  const isThreadHiddenOrRemoved = (environmentId: EnvironmentId, threadId: ThreadId): boolean => {
    if (disposed || !watched.has(environmentId)) return true;
    const key = threadKey({ environmentId, threadId });
    if (registry.get(environmentThreadShells.hiddenThreadKeysAtom).has(key)) return true;
    if (registry.get(environmentThreadShells.anyEnvironmentHidingAtom)) {
      const live = new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey));
      if (!live.has(key)) return true;
    }
    return false;
  };

  const canKeepWindowsSwNotification = (target: WindowsServiceWorkerNotificationTarget) =>
    windowsSwTarget === target &&
    !disposed &&
    target.clearGeneration === windowsClearGeneration &&
    !(document.visibilityState === "visible" && document.hasFocus()) &&
    hasDesktopNotifications(getClientSettings().notificationMode) &&
    !isThreadHiddenOrRemoved(target.environmentId, target.threadId);

  const trackNotification = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    notification: Notification,
  ) => {
    pending.get(notification.tag)?.notification.close();
    pending.set(notification.tag, { environmentId, threadId, notification });
    setNotificationBadge(pending.size);
  };
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, Array<ToastId>>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((id) => id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toastIds] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toastId of toastIds) toastManager.close(toastId);
      openToasts.delete(key);
    }
  };
  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  const closeOpenedThreadToasts = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => hidden.has(key) || (live !== null && !live.has(key));
    closeToasts(shouldClose);
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
    const pruned = windowsTracker.prune(shouldClose);
    if (pruned.dismissBanner) dismissWindowsBanners("dismiss");
    if (pruned.countChanged) setNotificationBadge(pruned.unreadCount);
  };
  const clearPending = (reason: "focus" | "dismiss" = "dismiss") => {
    windowsClearGeneration += 1;
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    dismissWindowsBanners(reason);
    windowsTracker.clear();
    setNotificationBadge(0);
  };

  const presentWindowsBrowserNotification = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    title: string,
    body: string,
  ) => {
    const showGeneration = ++windowsShowGeneration;
    const clearGeneration = windowsClearGeneration;
    const actionLabel = m(msg("Open thread"));
    const canPresent = () =>
      !disposed &&
      showGeneration === windowsShowGeneration &&
      clearGeneration === windowsClearGeneration &&
      !(document.visibilityState === "visible" && document.hasFocus()) &&
      hasDesktopNotifications(getClientSettings().notificationMode) &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      !isThreadHiddenOrRemoved(environmentId, threadId);

    const canCountUnread = () =>
      !disposed &&
      clearGeneration === windowsClearGeneration &&
      hasDesktopNotifications(getClientSettings().notificationMode) &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      !isThreadHiddenOrRemoved(environmentId, threadId);

    const fallbackToWebNotification = () => {
      windowsSwTarget = null;
      if (windowsSwRegistration) {
        closeWindowsBrowserSwBanners();
      }
      try {
        // Electron maps a persistent toast's Close button to click, which would
        // foreground the app on dismiss; browsers are unaffected.
        const options: WindowsNotificationOptions = {
          body,
          tag: WINDOWS_THREAD_NOTIFICATION_TAG,
          silent: true,
          renotify: true,
          requireInteraction: !window.desktopBridge?.showThreadNotification,
        };
        const notification = new Notification(title, options);
        activeWindowsWebNotification = { notification, environmentId, threadId };
        notification.addEventListener("click", () => {
          if (activeWindowsWebNotification?.notification === notification) {
            activeWindowsWebNotification = null;
          }
          notification.close();
          clearPending("dismiss");
          window.focus();
          void window.desktopBridge?.revealWindow().catch(() => undefined);
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId, threadId },
          });
        });
        notification.addEventListener("close", () => {
          if (activeWindowsWebNotification?.notification === notification) {
            activeWindowsWebNotification = null;
            windowsTracker.clearBanner({ environmentId, threadId });
          }
        });
        const count = windowsTracker.record(
          { environmentId, threadId },
          { updateBanner: showGeneration === windowsShowGeneration },
        );
        setNotificationBadge(count);
      } catch {
        // Some browsers expose Notification but reject desktop presentation.
      }
    };

    const showViaRegistration = async (
      registration: ServiceWorkerRegistration,
    ): Promise<"shown" | "failed" | "aborted"> => {
      const baseOptions: WindowsServiceWorkerNotificationOptions = {
        body,
        tag: WINDOWS_THREAD_NOTIFICATION_TAG,
        silent: true,
        renotify: true,
        requireInteraction: true,
        data: {
          environmentId,
          threadId,
          url: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
        },
      };
      const show = (withActions: boolean) => {
        const options: WindowsServiceWorkerNotificationOptions = withActions
          ? { ...baseOptions, actions: [{ action: "open-thread", title: actionLabel }] }
          : baseOptions;
        return registration.showNotification(title, options);
      };
      if (windowsSwSupportsActions) {
        try {
          await show(true);
          return "shown";
        } catch (error) {
          if (!(error instanceof TypeError)) return "failed";
          if (!canPresent()) return "aborted";
          try {
            await show(false);
            windowsSwSupportsActions = false;
            return "shown";
          } catch {
            return "failed";
          }
        }
      }
      try {
        await show(false);
        return "shown";
      } catch {
        return "failed";
      }
    };

    if (!window.isSecureContext || !getServiceWorkerContainer()) {
      fallbackToWebNotification();
      return;
    }

    enqueueWindowsSwOperation(async () => {
      const registration = await ensureWindowsSwRegistration();
      if (!canPresent()) {
        if (showGeneration !== windowsShowGeneration && canCountUnread()) {
          const count = windowsTracker.record({ environmentId, threadId }, { updateBanner: false });
          setNotificationBadge(count);
        }
        return;
      }
      if (registration) {
        if (activeWindowsWebNotification !== null) {
          activeWindowsWebNotification.notification.close();
          activeWindowsWebNotification = null;
        }
        const target = {
          environmentId,
          threadId,
          clearGeneration,
        };
        windowsSwTarget = target;
        const outcome = await showViaRegistration(registration);
        if (outcome === "aborted") {
          await closeWindowsSwNotifications(registration);
          return;
        }
        if (outcome === "shown") {
          if (!canKeepWindowsSwNotification(target)) {
            await closeWindowsSwNotifications(registration);
            return;
          }
          const count = windowsTracker.record({ environmentId, threadId });
          setNotificationBadge(count);
          return;
        }
        if (!hasActiveServiceWorker(registration) && windowsSwRegistration === registration) {
          windowsSwRegistration = null;
          windowsSwRegistrationPromise = null;
        }
        if (!canPresent()) {
          await closeWindowsSwNotifications(registration);
          return;
        }
      }
      fallbackToWebNotification();
    });
  };

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
  ) => {
    const { thread, status } = state;
    if (
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    )
      return;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const active = activeThread();
    const title =
      kind === "completion"
        ? m(msg("Thread completed"))
        : status === "approval"
          ? m(msg("Approval needed"))
          : status === "limited"
            ? m(msg("Usage limit reached"))
            : status === "failed"
              ? m(msg("Thread failed"))
              : status === "request"
                ? m(msg("Guest request"))
                : m(msg("Input needed"));
    if (hasNotificationSound(mode)) {
      void playNotificationSound(kind, () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      (active.environmentId !== environmentId || active.threadId !== thread.id)
    ) {
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
        title,
        description: thread.title,
        data: {
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId: thread.id },
            });
          },
        },
      });
      openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), toastId]);
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus())
    )
      return;
    if (isWindowsNotificationClient()) {
      const showDesktopNotification = window.desktopBridge?.showThreadNotification;
      if (showDesktopNotification) {
        const showGeneration = ++windowsShowGeneration;
        const clearGeneration = windowsClearGeneration;
        const payload = buildDesktopThreadNotification({
          environmentId,
          threadId: thread.id,
          title,
          body: thread.title,
          actionLabel: m(msg("Open thread")),
        });
        // The main process replaces the banner before its display result reaches this renderer.
        windowsTracker.clearBanner();
        if (activeWindowsWebNotification !== null) {
          activeWindowsWebNotification.notification.close();
          activeWindowsWebNotification = null;
        }
        void showDesktopNotification(payload)
          .then((result) => {
            if (result === "replaced") return;
            if (result === "suppressed") {
              if (
                showGeneration === windowsShowGeneration &&
                clearGeneration === windowsClearGeneration
              ) {
                clearPending("focus");
              }
              return;
            }
            if (result === "unsupported") {
              if (
                showGeneration === windowsShowGeneration &&
                clearGeneration === windowsClearGeneration &&
                !disposed &&
                hasDesktopNotifications(getClientSettings().notificationMode) &&
                typeof Notification !== "undefined" &&
                Notification.permission === "granted" &&
                !isThreadHiddenOrRemoved(environmentId, thread.id)
              ) {
                presentWindowsBrowserNotification(environmentId, thread.id, title, thread.title);
              }
              return;
            }
            if (result !== "shown") return;
            if (
              disposed ||
              clearGeneration !== windowsClearGeneration ||
              !hasDesktopNotifications(getClientSettings().notificationMode)
            ) {
              return;
            }
            if (isThreadHiddenOrRemoved(environmentId, thread.id)) {
              if (showGeneration === windowsShowGeneration) {
                void window.desktopBridge
                  ?.dismissThreadNotification?.({ reason: "dismiss" })
                  .catch(() => undefined);
              }
              return;
            }
            const count = windowsTracker.record(
              { environmentId, threadId: thread.id },
              { updateBanner: showGeneration === windowsShowGeneration },
            );
            setNotificationBadge(count);
          })
          .catch(() => undefined);
        return;
      }
      if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
      presentWindowsBrowserNotification(environmentId, thread.id, title, thread.title);
      return;
    }
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try {
      const notification = new Notification(title, {
        body: thread.title,
        tag: threadNotificationTag(environmentId, thread.id),
        silent: true,
      });
      trackNotification(environmentId, thread.id, notification);
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: thread.id },
        });
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    for (const rawThread of threads) {
      if (
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status = resolveThreadListStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      const needsAttention =
        status === "input" ||
        status === "request" ||
        status === "approval" ||
        status === "failed" ||
        status === "limited";
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !monitorHoldsWakeCompletion(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
    }
    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));
    const now = Date.now();
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet: state.raw.latestRunStopRequested === true,
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        if (state) present(environmentId, state, kind);
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (threads !== null) {
          observeThreads(environmentId, entry, threads);
          return;
        }
        entry.reconnecting = true;
        entry.gate.pause();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeToasts((key) => !activeIds.has(parseThreadKey(key).environmentId));
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (activeIds.has(entry.environmentId)) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
    const pruned = windowsTracker.prune((key) => !activeIds.has(parseThreadKey(key).environmentId));
    if (pruned.dismissBanner) dismissWindowsBanners("dismiss");
    if (pruned.countChanged) setNotificationBadge(pruned.unreadCount);
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending("dismiss");
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      const onFocusClear = () => clearPending("focus");
      const onVisibilityClear = () => {
        if (document.visibilityState === "visible" && document.hasFocus()) {
          clearPending("focus");
        }
      };
      const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(onFocusClear);
      const unsubscribeActivate = isWindowsNotificationClient()
        ? window.desktopBridge?.onThreadNotificationActivate?.(({ environmentId, threadId }) => {
            clearPending("dismiss");
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId },
            });
          })
        : undefined;
      window.addEventListener("focus", onFocusClear);
      document.addEventListener("visibilitychange", onVisibilityClear);
      const serviceWorker = isStandaloneWindowsBrowser() ? getServiceWorkerContainer() : null;
      const onSwMessage = (event: MessageEvent) => {
        if (event.origin !== "" && event.origin !== window.location.origin) return;
        const data = event.data;
        if (typeof data !== "object" || data === null) return;
        const payload = data as {
          readonly type?: unknown;
          readonly environmentId?: unknown;
          readonly threadId?: unknown;
        };
        if (
          payload.type !== WINDOWS_THREAD_NOTIFICATION_ACTIVATE_MESSAGE ||
          typeof payload.environmentId !== "string" ||
          typeof payload.threadId !== "string"
        ) {
          return;
        }
        const environmentId = payload.environmentId.trim();
        const threadId = payload.threadId.trim();
        if (environmentId.length === 0 || threadId.length === 0) return;
        clearPending("dismiss");
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: EnvironmentId.make(environmentId),
            threadId: ThreadId.make(threadId),
          },
        });
      };
      if (serviceWorker) {
        if (window.isSecureContext) {
          void ensureWindowsSwRegistration();
          if (document.visibilityState === "visible" && document.hasFocus()) {
            closeWindowsBrowserSwBanners();
          }
        }
        serviceWorker.addEventListener("message", onSwMessage);
      }
      stops.push(() => {
        unsubscribeBadgeClear?.();
        unsubscribeActivate?.();
        window.removeEventListener("focus", onFocusClear);
        document.removeEventListener("visibilitychange", onVisibilityClear);
        serviceWorker?.removeEventListener("message", onSwMessage);
        clearPending("dismiss");
      });
    }
    if (hasNotificationSound(nextMode)) {
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlockNotificationAudio();
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const onSettings = () => {
    applyMode();
    syncEnvironments();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadToasts);
  onSettings();

  return () => {
    disposed = true;
    unsubscribeSettings();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}
