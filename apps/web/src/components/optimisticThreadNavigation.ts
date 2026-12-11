import type { ScopedThreadRef } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import type { ThreadRouteTarget } from "../threadRoutes";

export interface PendingThreadNavigation {
  readonly id: number;
  readonly fromRouteKey: string;
  readonly target: ThreadRouteTarget;
}

let nextPendingNavigationId = 0;
let pendingNavigation: PendingThreadNavigation | null = null;
const listeners = new Set<() => void>();
let deferredRouterNavigationToken = 0;
let cancelPendingDeferredRouterNavigation: (() => void) | null = null;
let lastInteractiveInputAt = 0;

const ACTIVE_INPUT_QUIET_WINDOW_MS = 200;
const ACTIVE_INPUT_BACKOFF_STEP_MS = 100;
const ACTIVE_INPUT_MAX_WAIT_MS = 400;
const RAF_FAILSAFE_MS = 50;
const subscribedRouters = new WeakSet<AnyRouter>();

function isDraftRoutePathname(pathname: string, draftId: DraftId): boolean {
  const parts = pathname.replace(/\/$/, "").split("/");
  if (parts.length !== 3 || parts[0] !== "" || parts[1] !== "draft") return false;
  try {
    return decodeURIComponent(parts[2]!) === draftId;
  } catch {
    return false;
  }
}

function isServerThreadRoutePathname(pathname: string, ref: ScopedThreadRef): boolean {
  const parts = pathname.replace(/\/$/, "").split("/");
  if (parts.length !== 3 || parts[0] !== "") return false;
  try {
    return (
      decodeURIComponent(parts[1]!) === ref.environmentId &&
      decodeURIComponent(parts[2]!) === ref.threadId
    );
  } catch {
    return false;
  }
}

function matchesPendingDraftPathname(
  pathname: string,
  draftId: DraftId,
  draftStore: ReturnType<typeof useComposerDraftStore.getState>,
): boolean {
  if (isDraftRoutePathname(pathname, draftId)) return true;
  const promotedRef =
    draftStore.getDraftSession?.(draftId)?.promotedTo ??
    draftStore.getPromotedDraftRedirect?.(draftId) ??
    null;
  return promotedRef !== null && isServerThreadRoutePathname(pathname, promotedRef);
}

/**
 * Cancels pending deferred optimistic navigations whenever an unrelated route navigation begins
 * (such as Settings, Usage, utility pages, or browser Back), so a pending timer never yanks the
 * user back to the optimistic thread or draft.
 */
export function ensureOptimisticNavigationCancellation(router: AnyRouter): void {
  if (subscribedRouters.has(router) || typeof router.subscribe !== "function") return;
  subscribedRouters.add(router);
  router.subscribe("onBeforeLoad", ({ toLocation }) => {
    const pathname = toLocation.pathname;
    const draftStore = useComposerDraftStore.getState();
    const pendingDraft = draftStore.pendingDraftNavigation ?? null;
    const pendingThread = pendingNavigation;
    const matchesDraft =
      pendingDraft !== null &&
      matchesPendingDraftPathname(pathname, pendingDraft.draftId, draftStore);
    const matchesThread =
      pendingThread !== null &&
      (pendingThread.target.kind === "server"
        ? isServerThreadRoutePathname(pathname, pendingThread.target.threadRef)
        : matchesPendingDraftPathname(pathname, pendingThread.target.draftId, draftStore));
    // Always cancel any not-yet-fired deferred timer: either this navigation is unrelated (abort it)
    // or the router is already navigating to the target/promoted route directly.
    cancelDeferredRouterNavigation();
    if (!matchesDraft && !matchesThread) {
      if (pendingThread !== null) clearPendingThreadNavigation(pendingThread.id);
      if (pendingDraft !== null) draftStore.clearPendingDraftNavigation?.(pendingDraft.draftId);
    }
  });
}

function readNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Records active typing or wheel input so a pending post-paint router sync yields
 * past the immediate interaction burst instead of colliding with keystrokes or scroll.
 */
export function noteOptimisticNavigationInput(): void {
  lastInteractiveInputAt = readNowMs();
}

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getPendingThreadNavigationId(): number | null {
  return pendingNavigation?.id ?? null;
}

export function cancelDeferredRouterNavigation(): void {
  deferredRouterNavigationToken += 1;
  const cancel = cancelPendingDeferredRouterNavigation;
  cancelPendingDeferredRouterNavigation = null;
  cancel?.();
}

/**
 * Runs a router navigation after the optimistic Frame 0 commits and paints, keeping
 * TanStack Router reconciliation off the hot keydown/click frame. Superseded calls
 * cancel cleanly. Falls back to running synchronously when no browser frame API exists.
 */
export function schedulePostPaintRouterNavigation<T>(
  run: () => Promise<T> | T,
  options?: { readonly minDelayMs?: number },
): Promise<T | undefined> {
  cancelDeferredRouterNavigation();
  if (
    typeof window === "undefined" ||
    typeof window.requestAnimationFrame !== "function" ||
    typeof window.setTimeout !== "function"
  ) {
    return Promise.resolve(run());
  }
  const token = deferredRouterNavigationToken;
  const minDelayMs = Math.max(0, options?.minDelayMs ?? 0);
  const scheduledAt = readNowMs();
  return new Promise<T | undefined>((resolve, reject) => {
    let rafId: number | null = null;
    let rafFailsafeId: number | null = null;
    let timerId: number | null = null;
    let frameHandled = false;
    let settled = false;
    const cancel = () => {
      if (settled) return;
      settled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (rafFailsafeId !== null) {
        window.clearTimeout(rafFailsafeId);
        rafFailsafeId = null;
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      resolve(undefined);
    };
    const execute = () => {
      timerId = null;
      if (settled || token !== deferredRouterNavigationToken) {
        settled = true;
        resolve(undefined);
        return;
      }
      const now = readNowMs();
      const elapsed = now - scheduledAt;
      const sinceInput = lastInteractiveInputAt > 0 ? now - lastInteractiveInputAt : Infinity;
      if (sinceInput < ACTIVE_INPUT_QUIET_WINDOW_MS && elapsed < ACTIVE_INPUT_MAX_WAIT_MS) {
        const remaining = Math.min(
          ACTIVE_INPUT_BACKOFF_STEP_MS,
          ACTIVE_INPUT_MAX_WAIT_MS - elapsed,
        );
        timerId = window.setTimeout(execute, Math.max(16, Math.ceil(remaining)));
        return;
      }
      if (cancelPendingDeferredRouterNavigation === cancel) {
        cancelPendingDeferredRouterNavigation = null;
      }
      settled = true;
      Promise.resolve(run()).then(resolve, reject);
    };
    const onAfterFrame = () => {
      if (settled || frameHandled) return;
      frameHandled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (rafFailsafeId !== null) {
        window.clearTimeout(rafFailsafeId);
        rafFailsafeId = null;
      }
      timerId = window.setTimeout(execute, minDelayMs);
    };
    cancelPendingDeferredRouterNavigation = cancel;
    // Race rAF with a bounded failsafe so minimized or Wayland-throttled windows never stall.
    rafFailsafeId = window.setTimeout(onAfterFrame, RAF_FAILSAFE_MS);
    rafId = window.requestAnimationFrame(onAfterFrame);
  });
}

export function threadRouteTargetKey(target: ThreadRouteTarget): string {
  return target.kind === "draft"
    ? `draft:${target.draftId}`
    : `server:${target.threadRef.environmentId}:${target.threadRef.threadId}`;
}

function setPendingThreadNavigation(input: {
  readonly fromRouteKey: string;
  readonly target: ThreadRouteTarget;
}): number {
  nextPendingNavigationId += 1;
  pendingNavigation = {
    id: nextPendingNavigationId,
    fromRouteKey: input.fromRouteKey,
    target: input.target,
  };
  notify();
  return pendingNavigation.id;
}

export function commitPendingThreadNavigation(input: {
  readonly fromRouteKey: string;
  readonly target: ThreadRouteTarget;
  readonly beforeCommit?: () => void;
}): number {
  let id = 0;
  flushSync(() => {
    input.beforeCommit?.();
    id = setPendingThreadNavigation(input);
  });
  return id;
}

export function clearPendingThreadNavigation(id?: number): void {
  if (pendingNavigation === null) return;
  if (id !== undefined && pendingNavigation.id !== id) return;
  pendingNavigation = null;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): PendingThreadNavigation | null {
  return pendingNavigation;
}

export function usePendingThreadNavigation(): PendingThreadNavigation | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
