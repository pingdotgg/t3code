import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import {
  getAppModalReturnCoordinatorProjectKey,
  getAppModalReturnThreadTarget,
  isSidebarUtilityPage,
  resolveCoordinatorRouteProjectKey,
  startMainAppLocationTracking,
} from "./mainAppLocation";

interface MockRouterState {
  location: {
    pathname: string;
    href: string;
    state: { __TSR_index: number; __TSR_key?: string };
  };
  matches: Array<{ routeId: string; params: Record<string, unknown> }>;
}

function createMockRouter(initial: MockRouterState) {
  let state = initial;
  const listeners = new Map<string, Set<() => void>>();
  const router = {
    get state() {
      return state;
    },
    subscribe(event: string, cb: () => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(cb);
      listeners.set(event, set);
      return () => {
        set.delete(cb);
      };
    },
    history: {
      go: () => {},
    },
  };
  return {
    router: router as unknown as AnyRouter,
    emit(next: MockRouterState) {
      state = next;
      for (const cb of listeners.get("onResolved") ?? []) cb();
    },
  };
}

describe("mainAppLocation", () => {
  it("excludes legacy /projects/ paths from isSidebarUtilityPage while keeping utility routes", () => {
    expect(isSidebarUtilityPage("/projects/demo")).toBe(false);
    expect(isSidebarUtilityPage("/projects/demo/settings")).toBe(false);
    expect(isSidebarUtilityPage("/pull-requests")).toBe(true);
    expect(isSidebarUtilityPage("/issues")).toBe(true);
    expect(isSidebarUtilityPage("/workflows/")).toBe(true);
  });

  it("extracts coordinator projectKey from matched coordinator routes", () => {
    expect(
      resolveCoordinatorRouteProjectKey([
        { routeId: "__root__", params: {} },
        { routeId: "/_chat/coordinator/$projectKey", params: { projectKey: "demo-key" } },
      ]),
    ).toBe("demo-key");
    expect(
      resolveCoordinatorRouteProjectKey([
        {
          routeId: "/_chat/$environmentId/$threadId",
          params: { environmentId: "e", threadId: "t" },
        },
      ]),
    ).toBeNull();
  });

  it("tracks and preserves the Coordinator hub projectKey across Settings and Usage modals", () => {
    const mock = createMockRouter({
      location: {
        pathname: "/coordinator/demo-key",
        href: "/coordinator/demo-key?pane=context",
        state: { __TSR_index: 1, __TSR_key: "coord-1" },
      },
      matches: [
        { routeId: "__root__", params: {} },
        { routeId: "/_chat/coordinator/$projectKey", params: { projectKey: "demo-key" } },
      ],
    });
    const stop = startMainAppLocationTracking(mock.router);
    try {
      expect(getAppModalReturnCoordinatorProjectKey()).toBe("demo-key");
      expect(getAppModalReturnThreadTarget()).toBeNull();

      // Opening Settings or Usage must preserve the Coordinator hub return key.
      mock.emit({
        location: {
          pathname: "/settings/projects",
          href: "/settings/projects?project=demo-key",
          state: { __TSR_index: 2, __TSR_key: "settings-1" },
        },
        matches: [
          { routeId: "__root__", params: {} },
          { routeId: "/_chat/settings/projects", params: {} },
        ],
      });
      expect(getAppModalReturnCoordinatorProjectKey()).toBe("demo-key");

      mock.emit({
        location: {
          pathname: "/usage",
          href: "/usage",
          state: { __TSR_index: 3, __TSR_key: "usage-1" },
        },
        matches: [
          { routeId: "__root__", params: {} },
          { routeId: "/_chat/usage", params: {} },
        ],
      });
      expect(getAppModalReturnCoordinatorProjectKey()).toBe("demo-key");

      // Navigating to a regular thread replaces the coordinator return target with that thread.
      mock.emit({
        location: {
          pathname: "/env-1/thread-1",
          href: "/env-1/thread-1",
          state: { __TSR_index: 4, __TSR_key: "thread-1" },
        },
        matches: [
          { routeId: "__root__", params: {} },
          {
            routeId: "/_chat/$environmentId/$threadId",
            params: { environmentId: "env-1", threadId: "thread-1" },
          },
        ],
      });
      expect(getAppModalReturnCoordinatorProjectKey()).toBeNull();
      expect(getAppModalReturnThreadTarget()).toEqual({
        kind: "server",
        threadRef: { environmentId: "env-1", threadId: "thread-1" },
      });
    } finally {
      stop();
    }
  });
});
