import { msg } from "gt-react";
import type { MessageResolver } from "../i18n/messages";

import { toastManager } from "./ui/toast";

const SLOW_FRAME_MS = 200;
const COOLDOWN_MS = 30_000;
const HEAP_LIMIT_BYTES = 1.5 * 1024 ** 3;
const HEAP_CHECK_MS = 10_000;

/** Dev builds only: warns about long frames and a bloated JS heap so regressions show up while coding. */
export function startDevPerfAlarm(m: MessageResolver): () => void {
  let lastToastAt = Number.NEGATIVE_INFINITY;
  const stop: Array<() => void> = [];

  const supported = PerformanceObserver.supportedEntryTypes;
  const entryType = ["long-animation-frame", "longtask"].find((type) => supported.includes(type));
  if (entryType !== undefined) {
    const observer = new PerformanceObserver((list) => {
      const slowest = Math.max(0, ...list.getEntries().map((entry) => entry.duration));
      const now = performance.now();
      if (slowest <= SLOW_FRAME_MS || now - lastToastAt < COOLDOWN_MS) return;
      lastToastAt = now;
      toastManager.add({
        type: "warning",
        title: m(msg`Slow frame: ${{ ms: Math.round(slowest) }} ms`),
      });
    });
    observer.observe({ type: entryType, buffered: false });
    stop.push(() => observer.disconnect());
  }

  // Chromium-only, non-standard.
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  if (memory !== undefined) {
    const timer = setInterval(() => {
      if (memory.usedJSHeapSize <= HEAP_LIMIT_BYTES) return;
      clearInterval(timer);
      toastManager.add({
        type: "warning",
        title: m(msg`JS heap is ${{ mb: Math.round(memory.usedJSHeapSize / 1024 ** 2) }} MB`),
      });
    }, HEAP_CHECK_MS);
    stop.push(() => clearInterval(timer));
  }

  return () => {
    for (const fn of stop) fn();
  };
}
