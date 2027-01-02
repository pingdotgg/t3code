import { msg } from "gt-react";
import type { AnyRouter } from "@tanstack/react-router";
import type {
  DesktopGuideNotification,
  DesktopGuideNotificationTarget,
} from "@t3tools/contracts/ipc";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { getClientSettings } from "~/hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { observedPullRequestTitle, pullRequestEnvironment } from "~/state/pullRequests";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  notificationTag,
  playNotificationSound,
} from "~/threadNotifications";

import { toastManager } from "../../ui/toast";
import { readPullRequestListPreferences } from "../pullRequestListPreferences";
import { guideRunKey, useGuideRunStore, type GuideRunWatch } from "./guideRunStore";
import type { MessageResolver } from "~/i18n/messages";

const RUN_POLL_MS = 5_000;
const UNSEEN_RUN_MS = 60_000;

// The detail panel marks the guide tab it has on screen.
function isGuideShown(runKey: string): boolean {
  return document.querySelector(`[data-guide-shown="${CSS.escape(runKey)}"]`) !== null;
}

type GuideTarget = Omit<DesktopGuideNotificationTarget, "id">;

function openGuide(router: AnyRouter, { environmentId, reference }: GuideTarget): Promise<void> {
  useGuideRunStore.getState().showPageDetailTab(guideRunKey(environmentId, reference), "guide");
  return router.navigate({
    to: "/pull-requests",
    search: {
      ...readPullRequestListPreferences(),
      repository: reference.repository,
      number: reference.number,
      selectedProjectId: reference.projectId,
      selectedEnvironmentId: environmentId,
      ...(reference.host === undefined ? {} : { selectedHost: reference.host }),
    },
  });
}

function presentWebNotification(
  router: AnyRouter,
  target: GuideTarget,
  title: string,
  options: NotificationOptions,
) {
  try {
    const notification = new Notification(title, { ...options, silent: true });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      void openGuide(router, target);
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}

function presentWindowsFallback(router: AnyRouter, input: DesktopGuideNotification) {
  presentWebNotification(router, input, input.title, {
    body: input.body,
    tag: input.id,
    // Electron on Windows drops clicks after a toast moves into Notification Center.
    requireInteraction: true,
  });
}

/** Opens the guide of a clicked Windows notification, also one that outlived the page or the app. */
export function startGuideNotificationEvents(router: AnyRouter): void {
  const bridge = window.desktopBridge;
  if (bridge?.getClientPlatform() !== "win32") return;
  bridge.threadNotifications?.onEvent((event) => {
    if (event.type === "failed" && "reference" in event.notification) {
      presentWindowsFallback(router, event.notification);
    }
    if (event.type !== "activated" || !("reference" in event.target)) return;
    const { id } = event.target;
    void bridge.revealWindow().catch(() => undefined);
    // Until it is closed, the desktop app opens the guide again if this renderer crashes.
    void openGuide(router, event.target)
      .then(() => bridge.threadNotifications?.close(id))
      .catch(() => undefined);
  });
}

/** Polls every watched guide run and announces each one when it settles. App-lifetime. */
export function startGuideRunNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  m: MessageResolver,
): () => void {
  const running = new Map<string, () => void>();
  const sync = (watches: Readonly<Record<string, GuideRunWatch>>) => {
    for (const [key, stop] of running) {
      if (watches[key] !== undefined) continue;
      running.delete(key);
      stop();
    }
    for (const [key, watch] of Object.entries(watches)) {
      if (running.has(key)) continue;
      const stop = watchGuideRun(registry, router, key, watch, m);
      // The first read can settle the run before it is recorded as running.
      if (useGuideRunStore.getState().watches[key] === watch) running.set(key, stop);
      else stop();
    }
  };
  sync(useGuideRunStore.getState().watches);
  const unsubscribe = useGuideRunStore.subscribe((state, previous) => {
    if (state.watches !== previous.watches) sync(state.watches);
  });
  return () => {
    unsubscribe();
    for (const stop of running.values()) stop();
    running.clear();
  };
}

function watchGuideRun(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  runKey: string,
  watch: GuideRunWatch,
  m: MessageResolver,
): () => void {
  const atom = pullRequestEnvironment.reviewGuide({
    environmentId: watch.environmentId,
    input: watch.reference,
  });
  let sawRunning = watch.answeredRunning === true;
  let subscribing = true;
  let seen: PullRequestReviewGuideResult | null = null;
  const onGuide = (data: PullRequestReviewGuideResult) => {
    if (data.run?._tag === "Running") {
      sawRunning = true;
      return;
    }
    const failure =
      data.run?._tag === "Failed" && data.run.failedAt !== watch.previousFailedAt
        ? data.run.detail
        : null;
    const written =
      failure === null && data.guide !== null && data.guide.generatedAt !== watch.previousGuideAt;
    if (failure === null && !written) {
      if (sawRunning || Date.now() - watch.since > UNSEEN_RUN_MS) {
        useGuideRunStore.getState().settle(runKey);
      }
      return;
    }
    const store = useGuideRunStore.getState();
    store.settle(runKey);
    const looking = document.visibilityState === "visible" && document.hasFocus();
    if (looking && isGuideShown(runKey)) return;

    const title = failure === null ? m(msg("Review guide ready")) : m(msg("Review guide failed"));
    const body =
      watch.title ??
      observedPullRequestTitle(registry, watch.environmentId, watch.reference) ??
      `${watch.reference.repository} #${watch.reference.number}`;
    const mode = getClientSettings().notificationMode;
    if (hasNotificationSound(mode)) {
      void playNotificationSound(failure === null ? "completion" : "input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    if (looking) {
      const toastId = toastManager.add({
        type: failure === null ? "success" : "error",
        title,
        description: failure === null ? body : `${body}: ${failure}`,
        data: {
          hideCopyButton: true,
          leadingIcon:
            failure === null ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open guide")),
          onClick: () => {
            toastManager.close(toastId);
            void openGuide(router, watch);
          },
        },
      });
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    const tag = `guide:${runKey}`;
    const bridge = window.desktopBridge;
    if (bridge?.getClientPlatform() !== "win32") {
      presentWebNotification(router, watch, title, { body, tag });
      return;
    }
    const native: DesktopGuideNotification = {
      id: randomUUID(),
      tag: notificationTag(tag),
      environmentId: watch.environmentId,
      reference: watch.reference,
      title,
      body: body.slice(0, 1024),
    };
    void (bridge.threadNotifications?.show(native) ?? Promise.resolve(false))
      .catch(() => false)
      .then((accepted) => {
        if (!accepted) presentWindowsFallback(router, native);
      });
  };
  const unsubscribe = registry.subscribe(
    atom,
    (result) => {
      const data = AsyncResult.getOrElse(result, () => null);
      if (data === null || data === seen) return;
      seen = data;
      if (subscribing && watch.answeredRunning === true) return;
      onGuide(data);
    },
    { immediate: true },
  );
  subscribing = false;
  const timer = setInterval(() => {
    // Refreshing interrupts an in-flight read, so a read slower than the interval would never land.
    if (registry.get(atom).waiting) return;
    registry.refresh(atom);
  }, RUN_POLL_MS);
  return () => {
    clearInterval(timer);
    unsubscribe();
  };
}
