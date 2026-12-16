import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";

import {
  currentAppState,
  currentLowPowerMode,
  onAppStateChange,
  onLowPowerModeChange,
} from "../platform/deviceSignals.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";

// Same key as apps/mobile's agent-awareness device id; the keychain is per app, so it never shares.
const DEVICE_ID_KEY = "t3code.agent-awareness.device-id";

/** This install's id, as used for relay push registration and background-work leases. */
export function loadDeviceId(): string | null {
  const existing = t3Platform().getSecureItem(DEVICE_ID_KEY);
  return existing?.trim() ? existing : null;
}

/** This install's random id, created on first use and kept in the keychain. */
export function loadOrCreateDeviceId(): string {
  const existing = loadDeviceId();
  if (existing !== null) return existing;
  const created = randomUUID();
  t3Platform().setSecureItem(DEVICE_ID_KEY, created);
  return created;
}

const activity = BackgroundActivity.makeBackgroundActivity({
  clientKind: "mobile",
  clientId: Effect.sync(() => {
    try {
      return `mobile-${loadOrCreateDeviceId()}`;
    } catch {
      return "ephemeral-mobile-client";
    }
  }),
  appState: { current: currentAppState, onChange: onAppStateChange },
  lowPowerMode: { current: currentLowPowerMode, onChange: onLowPowerModeChange },
});

export const layerObserver = activity.layerObserver;
export const layerReporter = activity.layerReporter;
