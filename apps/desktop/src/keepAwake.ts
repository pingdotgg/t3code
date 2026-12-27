// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

export interface KeepAwakePowerMonitor {
  on(event: "on-ac" | "on-battery", listener: () => void): unknown;
  removeListener(event: "on-ac" | "on-battery", listener: () => void): unknown;
  isOnBatteryPower(): boolean;
}

export interface KeepAwakeSleepBlocker {
  start(type: "prevent-app-suspension"): number;
  stop(id: number): void;
}

export function createKeepAwakeController(
  monitor: KeepAwakePowerMonitor,
  blocker: KeepAwakeSleepBlocker,
  pollPower?: (listener: () => void) => () => void,
) {
  let enabled = false;
  let active = false;
  let blockerId: number | null = null;
  let stopPolling: (() => void) | undefined;
  function reconcile() {
    // Electron only guarantees power-source change events on macOS.
    if (pollPower && enabled && active) {
      stopPolling ??= pollPower(reconcile);
    } else if (stopPolling) {
      stopPolling();
      stopPolling = undefined;
    }
    let wanted = false;
    try {
      wanted = enabled && active && !monitor.isOnBatteryPower();
    } catch {
      // Unknown power source must not hold a sleep blocker.
    }
    if (wanted && blockerId === null) {
      blockerId = blocker.start("prevent-app-suspension");
    } else if (!wanted && blockerId !== null) {
      blocker.stop(blockerId);
      blockerId = null;
    }
  }
  monitor.on("on-ac", reconcile);
  monitor.on("on-battery", reconcile);
  return {
    setEnabled(value: boolean) {
      enabled = value;
      reconcile();
    },
    setActivity(value: boolean) {
      active = value;
      reconcile();
    },
    dispose() {
      monitor.removeListener("on-ac", reconcile);
      monitor.removeListener("on-battery", reconcile);
      enabled = false;
      reconcile();
    },
  };
}
