import {
  createRageClickDetector,
  problemAnalytics,
  startProblemAnalytics,
  trackProblem,
  type KeyValue,
  type QueuePersistence,
} from "@t3tools/client-runtime/problem-analytics";
import type { NavigationState, PartialState } from "@react-navigation/native";
import Constants from "expo-constants";
import { SQLiteStorage } from "expo-sqlite/kv-store";
import { Dimensions, Platform, type GestureResponderEvent } from "react-native";

import { getActiveLocale } from "../../i18n/messages";
import type { VoiceOutcome } from "../voice-input/voiceOutbox";

const SCREEN = /^\/[a-z0-9_\-/[\].]{0,79}$/i;
const QUEUE_KEY = "gils-analytics:queue";
const TAP_MAX_MS = 400;
const TAP_MAX_MOVE = 12;
const QUIET_MS = 1_100;

type AnyState = NavigationState | PartialState<NavigationState>;

/**
 * The focused route chain as a screen template (`/workspace/thread`). Route names never carry ids,
 * so nothing a person typed or picked reaches the event.
 */
export function screenTemplateFromState(state: AnyState | undefined): string | null {
  const names: string[] = [];
  let current: AnyState | undefined = state;
  while (current !== undefined) {
    const route: AnyState["routes"][number] | undefined = current.routes[current.index ?? 0];
    if (route === undefined) break;
    names.push(route.name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase());
    current = route.state as AnyState | undefined;
  }
  if (names.length === 0) return null;
  const template = `/${names.join("/")}`;
  return SCREEN.test(template) ? template : null;
}

type QueuedEvents = Parameters<QueuePersistence["put"]>[0];

/** The SDK's key-value store and queue in one SQLite file, so events survive an app kill. */
function sqliteStores(storage: SQLiteStorage): { storage: KeyValue; queue: QueuePersistence } {
  const readQueue = async (): Promise<QueuedEvents> => {
    try {
      const raw = await storage.getItemAsync(QUEUE_KEY);
      return raw === null ? [] : (JSON.parse(raw) as QueuedEvents);
    } catch {
      return [];
    }
  };
  return {
    storage: {
      get: (key: string) => storage.getItemSync(key),
      set: (key: string, value: string) => storage.setItemSync(key, value),
      remove: (key: string) => void storage.removeItemSync(key),
    },
    queue: {
      load: readQueue,
      async put(items: QueuedEvents) {
        const bySeq = new Map((await readQueue()).map((item) => [item.seq, item]));
        for (const item of items) bySeq.set(item.seq, item);
        await storage.setItemAsync(QUEUE_KEY, JSON.stringify([...bySeq.values()]));
      },
      async delete(seqs: number[]) {
        const drop = new Set(seqs);
        const kept = (await readQueue()).filter((item) => !drop.has(item.seq));
        await storage.setItemAsync(QUEUE_KEY, JSON.stringify(kept));
      },
      async clear() {
        await storage.removeItemAsync(QUEUE_KEY);
      },
    },
  };
}

interface ErrorUtilsLike {
  getGlobalHandler(): (error: unknown, isFatal?: boolean) => void;
  setGlobalHandler(handler: (error: unknown, isFatal?: boolean) => void): void;
}

function startMobileProblemAnalytics(os: "android" | "ios") {
  const { width, height } = Dimensions.get("screen");
  return startProblemAnalytics({
    version: Constants.expoConfig?.version ?? "0.0.0",
    dev: __DEV__,
    locale: getActiveLocale,
    platform: "android-native",
    os,
    device: Math.min(width, height) >= 600 ? "tablet" : "phone",
    auto: { errors: false, vitals: false, lifecycle: false, pwa: false, connectivity: false },
    ...sqliteStores(new SQLiteStorage("gils-analytics")),
  });
}

/**
 * Problem reports for Gils Analytics: errors, rage taps, slow voice messages and failed calls go
 * out over the T3 connection, only after the person switched it on in Settings → Diagnostics.
 * Runs while the app's modules load, so a client that cannot start must never throw here.
 */
export function installProblemAnalytics(start = startMobileProblemAnalytics): () => void {
  if (Platform.OS !== "android" && Platform.OS !== "ios") return () => {};
  let analytics: ReturnType<typeof startProblemAnalytics>;
  try {
    analytics = start(Platform.OS);
  } catch (cause) {
    console.warn(
      "[problem-analytics] could not start; the app runs without problem reports",
      cause,
    );
    return () => {};
  }
  const errorUtils: ErrorUtilsLike | undefined = Reflect.get(globalThis, "ErrorUtils");
  const previous = errorUtils?.getGlobalHandler();
  errorUtils?.setGlobalHandler((error, isFatal) => {
    analytics.captureError(error, { kind: "js", fatal: isFatal === true });
    if (isFatal) void analytics.flush();
    previous?.(error, isFatal);
  });
  return () => {
    if (previous !== undefined) errorUtils?.setGlobalHandler(previous);
  };
}

export function recordProblemAnalyticsScreen(state: NavigationState | undefined): void {
  const template = screenTemplateFromState(state);
  if (template !== null) problemAnalytics()?.screen(template);
}

/**
 * Rage taps: the root view's capture handlers see every touch; a quick touch that barely moved is a
 * tap, and three or more on the same native view within a second are reported once.
 */
export function createRageTapHandlers() {
  const detector = createRageClickDetector((rage) => trackProblem("rage_click", rage));
  let start: { x: number; y: number; at: number } | null = null;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  return {
    onTouchStartCapture(event: GestureResponderEvent) {
      const { pageX, pageY, timestamp } = event.nativeEvent;
      start = { x: pageX, y: pageY, at: timestamp };
    },
    onTouchEndCapture(event: GestureResponderEvent) {
      const { pageX, pageY, timestamp, target } = event.nativeEvent;
      const tap =
        start !== null &&
        timestamp - start.at <= TAP_MAX_MS &&
        Math.hypot(pageX - start.x, pageY - start.y) <= TAP_MAX_MOVE;
      start = null;
      if (!tap) return;
      detector.click(target, "other", timestamp);
      clearTimeout(quiet);
      quiet = setTimeout(detector.end, QUIET_MS);
    },
    onTouchCancelCapture() {
      start = null;
    },
  };
}

/** A recording's end as the plan's voice events; the words never leave the outbox. */
export function reportVoiceOutcome(outcome: VoiceOutcome): void {
  switch (outcome.kind) {
    case "done":
      trackProblem("voice_done", {
        ms: outcome.ms,
        audio_ms: outcome.audioMs,
        slow: outcome.slow,
        handed_over: outcome.handedOver,
      });
      return;
    case "no-speech":
      trackProblem("voice_no_speech", { audio_ms: outcome.audioMs });
      return;
    case "failed":
      trackProblem("voice_failed", {
        stage: outcome.stage,
        reason: outcome.reason,
        audio_ms: outcome.audioMs,
      });
  }
}
