import type { DesktopLiveBuildState } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDesktopLiveBuildStateAtom } from "./desktopLiveBuild";

const idleState: DesktopLiveBuildState = {
  available: true,
  sourceRoot: "/source",
  status: "idle",
  active: null,
  pending: null,
  shellOutdated: false,
  message: null,
  upstream: null,
  behind: null,
  pullSkipped: null,
};

describe("desktopLiveBuildStateAtom", () => {
  it("keeps a newer state event over a slower initial read, and reports the load once", async () => {
    let resolveInitial: ((state: DesktopLiveBuildState) => void) | undefined;
    let listener: ((state: DesktopLiveBuildState) => void) | undefined;
    const onLoaded = vi.fn();
    const atom = createDesktopLiveBuildStateAtom(
      () => ({
        getState: () =>
          new Promise<DesktopLiveBuildState>((resolve) => {
            resolveInitial = resolve;
          }),
        onState: (nextListener) => {
          listener = nextListener;
          return () => undefined;
        },
      }),
      onLoaded,
    );
    const registry = AtomRegistry.make();
    registry.mount(atom);

    await vi.waitFor(() => expect(listener).toBeDefined());
    const building: DesktopLiveBuildState = { ...idleState, status: "building" };
    listener?.(building);
    resolveInitial?.(idleState);

    await vi.waitFor(() => expect(onLoaded).toHaveBeenCalledWith(idleState));
    expect(onLoaded).toHaveBeenCalledTimes(1);
    expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toEqual(building);
    registry.dispose();
  });

  it("is null outside the desktop app, and when the state cannot be read", async () => {
    const outside = createDesktopLiveBuildStateAtom(() => undefined);
    const unreadable = createDesktopLiveBuildStateAtom(() => ({
      getState: () => Promise.reject(new Error("no handler")),
      onState: () => () => undefined,
    }));
    const registry = AtomRegistry.make();
    registry.mount(outside);
    registry.mount(unreadable);

    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(outside))).toBe(true));
    expect(AsyncResult.getOrElse(registry.get(outside), () => idleState)).toBeNull();
    expect(AsyncResult.getOrElse(registry.get(unreadable), () => null)).toBeNull();
    registry.dispose();
  });
});
