import { DEFAULT_CLIENT_SETTINGS, type DesktopSnapShotState } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { desktopSnapShotAtom, refreshDesktopSnapShotState } from "./desktopSnapShot";

const ready: DesktopSnapShotState = {
  mode: "portal",
  shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  shortcutRegistered: true,
  shortcutMessage: null,
  message: null,
};
const stale: DesktopSnapShotState = {
  ...ready,
  shortcutRegistered: false,
  message: "Shortcut permission needed",
};

const failOnError = (error: unknown) => {
  throw error;
};

it("resolves a superseded read to the newest read's result, or undefined after unmount", async () => {
  const deferred = () => Promise.withResolvers<DesktopSnapShotState>();
  const [older, newer, rejected, accepted, olderAgain, failing, closing, remounted] = [
    deferred(),
    deferred(),
    deferred(),
    deferred(),
    deferred(),
    deferred(),
    deferred(),
    deferred(),
  ] as const;
  const getSnapShotState = vi
    .fn<() => Promise<DesktopSnapShotState>>()
    .mockResolvedValueOnce(ready);
  for (const read of [older, newer, rejected, accepted, olderAgain, failing, closing, remounted]) {
    getSnapShotState.mockReturnValueOnce(read.promise);
  }
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      desktopBridge: { getSnapShotState, onSnapShotEvent: () => () => {} },
    }),
  );
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  try {
    const release = registry.mount(desktopSnapShotAtom);
    const olderRead = refreshDesktopSnapShotState(registry, failOnError);
    const newerRead = refreshDesktopSnapShotState(registry, failOnError);
    older.resolve(stale);
    newer.resolve(ready);
    expect(await olderRead).toEqual(ready);
    expect(await newerRead).toEqual(ready);
    expect(registry.get(desktopSnapShotAtom).state).toEqual(ready);

    const rejectedError = vi.fn();
    const rejectedRead = refreshDesktopSnapShotState(registry, rejectedError);
    const acceptedRead = refreshDesktopSnapShotState(registry, failOnError);
    rejected.reject(new Error("older read failed"));
    accepted.resolve(ready);
    expect(await rejectedRead).toEqual(ready);
    expect(await acceptedRead).toEqual(ready);
    expect(rejectedError).not.toHaveBeenCalled();

    const olderError = vi.fn();
    const newerError = vi.fn();
    const olderAgainRead = refreshDesktopSnapShotState(registry, olderError);
    const failingRead = refreshDesktopSnapShotState(registry, newerError);
    const failure = new Error("bridge closed");
    olderAgain.resolve(stale);
    failing.reject(failure);
    expect(await olderAgainRead).toBeUndefined();
    expect(await failingRead).toBeUndefined();
    expect(olderError).not.toHaveBeenCalled();
    expect(newerError).toHaveBeenCalledExactlyOnceWith(failure);

    const set = vi.spyOn(registry, "set");
    const closingRead = refreshDesktopSnapShotState(registry, failOnError);
    release();
    for (const task of tasks.splice(0)) task();
    registry.mount(desktopSnapShotAtom);
    remounted.resolve(ready);
    closing.resolve(stale);
    expect(await closingRead).toBeUndefined();
    expect(set).toHaveBeenCalledExactlyOnceWith(desktopSnapShotAtom, {
      state: ready,
      refreshError: null,
    });
    expect(registry.get(desktopSnapShotAtom).state).toEqual(ready);
  } finally {
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
