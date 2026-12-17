import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { requireOptionalNativeModule, type EventSubscription } from "expo";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { environmentThreadShells } from "../../state/threads";
import {
  buildWatchSnapshot,
  nextWatchSnoozeWakeMs,
  watchReplyToOutboxMessage,
} from "./watchSnapshot";

interface WatchConnectivityModule {
  isAvailable(): boolean;
  /** False when WatchConnectivity rejected the snapshot. */
  updateSnapshot(json: string): boolean;
  pendingReplies(): ReadonlyArray<{ readonly id?: unknown }>;
  acknowledgeReplies(ids: ReadonlyArray<string>): void;
  addListener(event: "onAvailabilityChange", listener: () => void): EventSubscription;
  addListener(event: "onRepliesAvailable", listener: () => void): EventSubscription;
}

// Null on development clients built before the watch bridge existed.
const watchModule = requireOptionalNativeModule<WatchConnectivityModule>("T3WatchConnectivity");

// A busy turn updates its thread shell many times a second. The watch only
// needs the latest list, so build and send it at most this often.
const PUBLISH_INTERVAL_MS = 2_000;

// True once every enabled environment has a shell snapshot, cached or live.
// Until then an empty list may only mean "not loaded", and sending it would
// replace the watch's last good list.
const watchInboxLoadedAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return false;
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    if (Option.isNone(get(environmentShell.stateValueAtom(environmentId)).snapshot)) return false;
  }
  return true;
});

// Replies whose outbox write is in flight. The native inbox keeps each reply
// until it is acknowledged, so a drain that starts during a write must not
// enqueue it again.
const inFlightReplyIds = new Set<string>();

function drainWatchReplies(module: WatchConnectivityModule): void {
  for (const payload of module.pendingReplies()) {
    const id = typeof payload.id === "string" ? payload.id : null;
    if (id === null || inFlightReplyIds.has(id)) continue;
    const message = watchReplyToOutboxMessage(payload, new Date().toISOString());
    if (message === null) {
      module.acknowledgeReplies([id]);
      continue;
    }
    inFlightReplyIds.add(id);
    // Acknowledge only once the outbox holds it; until then the reply stays
    // in the native inbox and survives the app being killed.
    enqueueThreadOutboxMessage(message)
      .then(
        () => module.acknowledgeReplies([id]),
        (error: unknown) => {
          console.warn("[watch] could not queue a reply from Apple Watch", error);
        },
      )
      .finally(() => inFlightReplyIds.delete(id));
  }
}

/** Sends the current inbox if it changed since the last accepted send. */
function publishLatestSnapshot(
  module: WatchConnectivityModule,
  lastSent: { json: string | null },
): boolean {
  const snapshot = buildWatchSnapshot({
    threads: appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    now: new Date().toISOString(),
  });
  if (snapshot.threads.length === 0 && !appAtomRegistry.get(watchInboxLoadedAtom)) return true;
  const json = JSON.stringify(snapshot);
  if (json === lastSent.json) return true;
  if (!module.updateSnapshot(json)) return false;
  lastSent.json = json;
  return true;
}

/**
 * Sends the inbox to the watch while one is available. Reads the shells
 * outside React and only when the timer fires, so a streaming turn costs a
 * flag flip per update rather than a rebuilt snapshot.
 */
function startSnapshotPublishing(module: WatchConnectivityModule): () => void {
  const lastSent = { json: null as string | null };
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Snooze expiry changes the inbox without changing any atom.
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  const armSnoozeWake = () => {
    if (wakeTimer !== null) clearTimeout(wakeTimer);
    wakeTimer = null;
    const nowMs = Date.now();
    const wakeMs = nextWatchSnoozeWakeMs(
      appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
      nowMs,
    );
    if (wakeMs !== null) {
      wakeTimer = setTimeout(schedule, Math.min(wakeMs - nowMs + 1_000, 2 ** 31 - 1));
    }
  };
  let retries = 0;
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = null;
      armSnoozeWake();
      if (!publishLatestSnapshot(module, lastSent) && retries < 2) {
        retries++;
        schedule();
      } else {
        retries = 0;
      }
    }, PUBLISH_INTERVAL_MS);
  };
  const unsubscribers = [
    appAtomRegistry.subscribe(environmentThreadShells.threadShellsAtom, schedule),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, schedule),
    appAtomRegistry.subscribe(watchInboxLoadedAtom, schedule),
  ];
  // A new session (such as switching to another watch) starts without the
  // last context, so resend even when the inbox did not change.
  const sessionSubscription = module.addListener("onAvailabilityChange", () => {
    lastSent.json = null;
    schedule();
  });
  schedule();
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    sessionSubscription.remove();
    if (timer !== null) clearTimeout(timer);
    if (wakeTimer !== null) clearTimeout(wakeTimer);
  };
}

function subscribeToAvailability(onChange: () => void): () => void {
  const subscription = watchModule?.addListener("onAvailabilityChange", onChange);
  return () => subscription?.remove();
}

function readAvailability(): boolean {
  return watchModule?.isAvailable() ?? false;
}

/**
 * Feeds the T3 Code Apple Watch app (apps/mobile/watch): publishes the thread
 * inbox while a paired watch has the app, and sends replies dictated on the
 * watch through the thread outbox like a typed follow-up.
 */
export function WatchCompanionCoordinator() {
  const available = useSyncExternalStore(subscribeToAvailability, readAvailability);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the native watch bridge and app foregrounding to drain watch replies while mounted
  useEffect(() => {
    if (watchModule === null) return;
    const module = watchModule;
    const subscription = module.addListener("onRepliesAvailable", () => drainWatchReplies(module));
    // Opening the app retries replies whose outbox write failed.
    const appStateSubscription = AppState.addEventListener("change", (state) => {
      if (state === "active") drainWatchReplies(module);
    });
    // Catch up on replies that arrived before JS subscribed, such as one that
    // launched the app in the background or one left by a killed app.
    drainWatchReplies(module);
    return () => {
      subscription.remove();
      appStateSubscription.remove();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds atom-registry subscriptions and timers that publish to the native watch session while one is available
  useEffect(() => {
    if (!available || watchModule === null) return;
    return startSnapshotPublishing(watchModule);
  }, [available]);

  return null;
}
