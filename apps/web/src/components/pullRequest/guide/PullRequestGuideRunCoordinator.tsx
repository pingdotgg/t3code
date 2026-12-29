import { msg } from "gt-react";
import type { AnyRouter } from "@tanstack/react-router";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { getClientSettings } from "~/hooks/useSettings";
import { observedPullRequestTitle, pullRequestEnvironment } from "~/state/pullRequests";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "~/threadNotifications";
import { useThreadPopoutStore } from "~/threadPopoutStore";

import { toastManager } from "../../ui/toast";
import { readPullRequestListPreferences } from "../pullRequestListPreferences";
import { useGuideRunStore, type GuideRunWatch } from "./guideRunStore";
import type { MessageResolver } from "~/i18n/messages";

const RUN_POLL_MS = 5_000;
const UNSEEN_RUN_MS = 60_000;

function isFocusedDocument(doc: Document): boolean {
  return doc.visibilityState === "visible" && doc.hasFocus();
}

function focusedAppDocument(): Document | null {
  if (isFocusedDocument(document)) return document;
  for (const popout of useThreadPopoutStore.getState().popouts) {
    if (popout.window.closed) continue;
    try {
      const popoutDocument = popout.window.document;
      if (isFocusedDocument(popoutDocument)) return popoutDocument;
    } catch {
      // A closing pop-out window cannot be inspected.
    }
  }
  return null;
}

// The detail panel marks the guide tab it has on screen.
function isGuideShown(doc: Document, runKey: string): boolean {
  return doc.querySelector(`[data-guide-shown="${CSS.escape(runKey)}"]`) !== null;
}

function revealMainWindow(): void {
  window.focus();
  void window.desktopBridge?.revealWindow().catch(() => undefined);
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
    const focusedDocument = focusedAppDocument();
    if (focusedDocument !== null && isGuideShown(focusedDocument, runKey)) return;

    const title = failure === null ? m(msg("Review guide ready")) : m(msg("Review guide failed"));
    const body =
      watch.title ??
      observedPullRequestTitle(registry, watch.environmentId, watch.reference) ??
      `${watch.reference.repository} #${watch.reference.number}`;
    const open = () => {
      useGuideRunStore.getState().showPageDetailTab(runKey, "guide");
      void router.navigate({
        to: "/pull-requests",
        search: {
          ...readPullRequestListPreferences(),
          repository: watch.reference.repository,
          number: watch.reference.number,
          selectedProjectId: watch.reference.projectId,
          selectedEnvironmentId: watch.environmentId,
          ...(watch.reference.host === undefined ? {} : { selectedHost: watch.reference.host }),
        },
      });
    };
    const mode = getClientSettings().notificationMode;
    if (hasNotificationSound(mode)) {
      void playNotificationSound(failure === null ? "completion" : "input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    if (focusedDocument !== null) {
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
            if (!document.hasFocus()) revealMainWindow();
            open();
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
    try {
      const notification = new Notification(title, { body, tag: `guide:${runKey}`, silent: true });
      notification.addEventListener("click", () => {
        notification.close();
        revealMainWindow();
        open();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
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
