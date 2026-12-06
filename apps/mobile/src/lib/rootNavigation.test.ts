import { expect, it, vi } from "vite-plus/test";
import type { NavigationContainerRef } from "@react-navigation/native";

vi.mock("@react-navigation/native", () => ({
  createNavigationContainerRef: () => ({
    current: null as { isReady(): boolean } | null,
    isReady() {
      return this.current?.isReady() ?? false;
    },
    dispatched: [] as Array<unknown>,
    dispatch(action: unknown) {
      this.dispatched.push(action);
    },
    getRootState: () => ({ key: "root" }),
  }),
}));

const { activateAppWindow, allocateAppWindowId, closeAppWindow } = await import("./appWindows");
const {
  attachRootNavigation,
  deliverWarmUrl,
  flushRootNavigationQueue,
  linkToRootPath,
  registerWindowUrlListener,
  rootNavigationForWindow,
  rootNavigationRef,
  rootNavigationRoutes,
  rootNavigationWindowId,
  rootNavigationWindowStatus,
  whenRootNavigationReady,
} = await import("./rootNavigation");

function fakeContainer(routes: Array<{ readonly key: string; readonly name: string }> = []) {
  return {
    isReady: () => true,
    getRootState: () => ({ key: "root", routes }),
  } as unknown as NavigationContainerRef<ReactNavigation.RootParamList>;
}

it("keeps the newer container when an older root unmounts after it attached", () => {
  // Android activity replacement mounts the new root before the old one unmounts.
  const previousId = allocateAppWindowId();
  const currentId = allocateAppWindowId();
  const detachPrevious = attachRootNavigation(previousId, fakeContainer());
  const current = fakeContainer();
  const detachCurrent = attachRootNavigation(currentId, current);

  detachPrevious();
  expect(rootNavigationRef.current).toBe(current);
  expect(rootNavigationRef.isReady()).toBe(true);

  detachCurrent();
  expect(rootNavigationRef.current).toBeNull();
});

it("follows the window in use, marks closed windows immediately, and excludes them from routes and fallback", () => {
  const firstId = allocateAppWindowId();
  const secondId = allocateAppWindowId();
  const first = fakeContainer([{ key: "draft-a", name: "NewTaskDraft" }]);
  const second = fakeContainer([{ key: "draft-b", name: "NewTaskDraft" }]);
  const detachFirst = attachRootNavigation(firstId, first);
  activateAppWindow(firstId);
  const detachSecond = attachRootNavigation(secondId, second);
  expect(rootNavigationRef.current).toBe(first);
  expect(rootNavigationWindowStatus(secondId)).toBe("waiting");

  activateAppWindow(secondId);
  expect(rootNavigationRef.current).toBe(second);
  expect(rootNavigationForWindow(firstId)).toBe(first);
  expect(rootNavigationForWindow(secondId)).toBe(second);
  activateAppWindow(firstId);
  expect(rootNavigationRef.current).toBe(first);
  expect(rootNavigationWindowId()).toBe(firstId);
  expect(rootNavigationWindowStatus(firstId)).toBe("current");

  // Between closeAppWindow and ref cleanup, firstId is already closed and omitted from live routes.
  closeAppWindow(firstId);
  expect(rootNavigationWindowStatus(firstId)).toBe("closed");
  expect(rootNavigationRef.current).toBe(second);
  expect(rootNavigationRoutes().routes.map((route) => route.key)).toEqual(["draft-b"]);
  detachFirst();
  expect(rootNavigationForWindow(firstId)).toBeNull();

  // Closing the last window leaves no fallback ref even before its ref detaches.
  closeAppWindow(secondId);
  expect(rootNavigationWindowStatus(secondId)).toBe("closed");
  expect(rootNavigationRef.current).toBeNull();
  expect(rootNavigationRoutes().routes).toEqual([]);
  detachSecond();
});

it("runs queued navigation and warm URLs when a mounting window finishes or hands back", () => {
  const winA = allocateAppWindowId();
  const winB = allocateAppWindowId();
  const urlsA = vi.fn();
  const urlsB = vi.fn();
  const unsubA = registerWindowUrlListener(winA, urlsA);
  const detachA = attachRootNavigation(winA, fakeContainer());
  activateAppWindow(winA);

  // B becomes active before its container mounts: warm URL queues and delivers once to B when ready.
  activateAppWindow(winB);
  expect(rootNavigationRef.current).toBeNull();
  deliverWarmUrl("t3code://threads/env/t-b");
  expect(urlsA).not.toHaveBeenCalled();
  expect(urlsB).not.toHaveBeenCalled();

  const unsubB = registerWindowUrlListener(winB, urlsB);
  const detachB = attachRootNavigation(winB, fakeContainer());
  flushRootNavigationQueue();
  expect(urlsB).toHaveBeenCalledExactlyOnceWith("t3code://threads/env/t-b");
  expect(urlsA).not.toHaveBeenCalled();
  unsubB();
  closeAppWindow(winB);
  detachB();

  // C activates while mounting, receives a queued action + warm URL, then closes before ready: A gets both once.
  const winC = allocateAppWindowId();
  const queued = vi.fn();
  const mounting = {
    isReady: () => false,
  } as NavigationContainerRef<ReactNavigation.RootParamList>;
  const detachC = attachRootNavigation(winC, mounting);
  activateAppWindow(winC);
  whenRootNavigationReady(queued);
  deliverWarmUrl("t3code://threads/env/t-a");
  expect(queued).not.toHaveBeenCalled();
  expect(urlsA).not.toHaveBeenCalled();

  closeAppWindow(winC);
  detachC();
  expect(queued).toHaveBeenCalledOnce();
  expect(urlsA).toHaveBeenCalledExactlyOnceWith("t3code://threads/env/t-a");
  unsubA();
  closeAppWindow(winA);
  detachA();
});

it("holds navigation until the container is ready, then runs it once", () => {
  const windowId = allocateAppWindowId();
  const navigate = vi.fn();
  const failing = vi.fn(() => {
    throw new Error("unknown route");
  });
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  whenRootNavigationReady(failing);
  whenRootNavigationReady(navigate);
  expect(navigate).not.toHaveBeenCalled();

  const detach = attachRootNavigation(windowId, fakeContainer());
  flushRootNavigationQueue();
  flushRootNavigationQueue();
  expect(failing).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledOnce();
  expect(logged).toHaveBeenCalledOnce();

  whenRootNavigationReady(navigate);
  expect(navigate).toHaveBeenCalledTimes(2);
  detach();
  logged.mockRestore();
});

it("rejects an href without a leading slash, as useLinkTo does", () => {
  const windowId = allocateAppWindowId();
  const toAction = vi.fn(() => ({ type: "NAVIGATE" }));
  const detach = attachRootNavigation(windowId, fakeContainer());
  const { dispatched } = rootNavigationRef as unknown as { dispatched: Array<unknown> };

  expect(() => linkToRootPath("threads/env/t1", toAction)).toThrow(
    "The href must start with '/' (threads/env/t1).",
  );
  expect(toAction).not.toHaveBeenCalled();

  linkToRootPath("/threads/env/t1", toAction);
  expect(toAction).toHaveBeenCalledExactlyOnceWith("/threads/env/t1");
  expect(dispatched).toEqual([{ target: "root", type: "NAVIGATE" }]);
  detach();
});
