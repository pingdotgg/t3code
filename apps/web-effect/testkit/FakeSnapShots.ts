import type { DesktopSnapShot, DesktopSnapShotEvent } from "@t3tools/contracts/ipc";

import { ONE_PIXEL_PNG } from "./ComposerHost.ts";

export const CAPTURE_SOURCE = {
  kind: "snap-shot" as const,
  capturedAt: "2026-12-01T12:00:00.000Z",
  appName: "Safari",
  windowTitle: "Docs",
};
// The desktop app's window captures: it says one started, then that it is ready to read.
export const desktopCaptures = () => {
  const listeners = new Set<(event: DesktopSnapShotEvent) => void>();
  const pending: Array<DesktopSnapShot> = [];
  const emit = (event: DesktopSnapShotEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    desktop: {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      listPendingSnapShots: async () => pending.map(({ dataUrl: _, ...item }) => item),
      readSnapShot: async (id: string) => pending.find((capture) => capture.id === id)!,
      dismissSnapShotAnimation: async () => {},
      acknowledgeSnapShot: async (id: string) => {
        pending.splice(
          pending.findIndex((capture) => capture.id === id),
          1,
        );
      },
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    },
    capture: (id: string) => {
      emit({ type: "started", id });
      pending.push({
        id,
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: ONE_PIXEL_PNG.length,
        source: CAPTURE_SOURCE,
        dataUrl: `data:image/png;base64,${btoa(String.fromCharCode(...ONE_PIXEL_PNG))}`,
      });
      emit({ type: "ready", id });
    },
  };
};
