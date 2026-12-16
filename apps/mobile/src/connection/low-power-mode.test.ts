import { describe, expect, it } from "@effect/vitest";

import { makeLowPowerModeSource } from "./low-power-mode";

function fakePlatform() {
  const reads: Array<(enabled: boolean) => void> = [];
  let eventListener: ((enabled: boolean) => void) | undefined;
  let activeListener: (() => void) | undefined;
  return {
    reads,
    event: (enabled: boolean) => eventListener?.(enabled),
    resume: () => activeListener?.(),
    platform: {
      read: () => new Promise<boolean>((resolve) => reads.push(resolve)),
      onEvent: (listener: (enabled: boolean) => void) => {
        eventListener = listener;
        return () => (eventListener = undefined);
      },
      onActive: (listener: () => void) => {
        activeListener = listener;
        return () => (activeListener = undefined);
      },
    },
  };
}

describe("makeLowPowerModeSource", () => {
  it("reads the mode again on resume, when no change event arrived", async () => {
    const fake = fakePlatform();
    const seen: boolean[] = [];
    makeLowPowerModeSource(fake.platform).onChange((enabled) => seen.push(enabled));
    fake.reads[0]?.(false);
    await Promise.resolve();

    fake.resume();
    fake.reads[1]?.(true);
    await Promise.resolve();

    expect(seen).toEqual([false, true]);
  });

  it("drops a read that a newer change event overtook", async () => {
    const fake = fakePlatform();
    const seen: boolean[] = [];
    makeLowPowerModeSource(fake.platform).onChange((enabled) => seen.push(enabled));
    fake.event(true);
    fake.reads[0]?.(false);
    await Promise.resolve();

    expect(seen).toEqual([true]);
  });
});
