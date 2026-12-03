import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { linkedThreadRouteParams } from "./linkedThreadSurface";
import { Route as LinkedThreadRoute } from "./routes/_chat.linked.$viaEnvironmentId.$linkedEnvironmentId.$linkedThreadId";
import { makeThreadProjectionFixture } from "./test-fixtures";

import {
  isThreadRoutePathname,
  isThreadRouteSnapshotAuthoritative,
  resolveActiveThreadRouteRef,
  resolveThreadRouteRenderState,
  resolveThreadRouteTarget,
} from "./threadRoutes";

describe("threadRoutes", () => {
  it("matches only the thread's own route pathname", () => {
    const ref = scopeThreadRef("env-1" as never, ThreadId.make("thread-1"));

    expect(isThreadRoutePathname("/env-1/thread-1", ref)).toBe(true);
    expect(isThreadRoutePathname("/env-1/thread-1/", ref)).toBe(true);
    expect(isThreadRoutePathname("/new", ref)).toBe(false);
    expect(isThreadRoutePathname("/env-1/thread-2", ref)).toBe(false);
    expect(isThreadRoutePathname("/env-2/thread-1", ref)).toBe(false);
    expect(isThreadRoutePathname("/draft/thread-1", ref)).toBe(false);
    expect(isThreadRoutePathname("/env-1/thread-1/extra", ref)).toBe(false);

    const encodedRef = scopeThreadRef("env space" as never, ThreadId.make("mcp:example/part"));
    expect(isThreadRoutePathname("/env%20space/mcp%3Aexample%2Fpart", encodedRef)).toBe(true);
    expect(isThreadRoutePathname("/env%20space/mcp%3Aexample%2Fpart/", encodedRef)).toBe(true);
    expect(isThreadRoutePathname("/env%20space/mcp%3Aexample/part", encodedRef)).toBe(false);
    expect(isThreadRoutePathname("/env%20space/mcp%253Aexample%2Fpart", encodedRef)).toBe(false);
    expect(isThreadRoutePathname("/env%20space/mcp%ZZexample", encodedRef)).toBe(false);
    expect(isThreadRoutePathname("/env%20space/mcp%3Aexample%2Fpart/extra", encodedRef)).toBe(
      false,
    );
    expect(
      isThreadRoutePathname(
        "/env-1/mcp%253Aexample",
        scopeThreadRef("env-1" as never, ThreadId.make("mcp%3Aexample")),
      ),
    ).toBe(true);
  });

  it("matches encoded MCP thread IDs from router navigation", async () => {
    const root = createRootRoute();
    const thread = createRoute({ getParentRoute: () => root, path: "$environmentId/$threadId" });
    const newThread = createRoute({ getParentRoute: () => root, path: "new" });
    const router = createRouter({
      routeTree: root.addChildren([thread, newThread]),
      history: createMemoryHistory({ initialEntries: ["/new"] }),
    });
    await router.load();
    const ref = scopeThreadRef("local" as never, ThreadId.make("mcp:example"));
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ref.environmentId, threadId: ref.threadId },
    });
    expect(router.state.location.pathname).toBe("/local/mcp%3Aexample");
    expect(router.state.matches.at(-1)?.params).toEqual(ref);
    expect(isThreadRoutePathname(router.state.location.pathname, ref)).toBe(true);
    await router.navigate({ to: "/new" });
    expect(isThreadRoutePathname(router.state.location.pathname, ref)).toBe(false);
  });

  it("does not take a linked environment's thread route for a thread this client can open", () => {
    // The layout reads every match's params untyped, as here.
    const params: Record<string, string> = linkedThreadRouteParams({
      viaEnvironmentId: "env-1" as never,
      environmentId: "env-2" as never,
      threadId: ThreadId.make("thread-there"),
    });

    expect(resolveThreadRouteTarget(params)).toBeNull();
  });

  it("resolves the backing thread while a draft route is being promoted", () => {
    const target = resolveThreadRouteTarget({ draftId: "draft-1" });

    expect(
      resolveActiveThreadRouteRef(target, {
        environmentId: "env-1" as never,
        threadId: ThreadId.make("draft-thread"),
        promotedTo: scopeThreadRef("env-2" as never, ThreadId.make("server-thread")),
      }),
    ).toEqual({
      environmentId: "env-2",
      threadId: "server-thread",
    });
    expect(
      resolveActiveThreadRouteRef(
        target,
        null,
        scopeThreadRef("env-2" as never, ThreadId.make("server-thread")),
      ),
    ).toEqual({ environmentId: "env-2", threadId: "server-thread" });
  });

  it("does not treat a draft's reserved thread ref as an active sidebar thread", () => {
    const target = resolveThreadRouteTarget({ draftId: "draft-1" });

    expect(
      resolveActiveThreadRouteRef(target, {
        environmentId: "env-1" as never,
        threadId: ThreadId.make("draft-thread"),
        promotedTo: null,
      }),
    ).toBeNull();
  });

  it.each([
    { status: "cached", source: "server thread" },
    { status: "cached", source: "draft" },
  ] as const)(
    "keeps available $source visible while the shell is $status",
    ({ status, source }) => {
      expect(
        resolveThreadRouteRenderState({
          bootstrapComplete: isThreadRouteSnapshotAuthoritative(status),
          serverThreadExists: source === "server thread",
          serverThreadDeleted: false,
          unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
          draftThreadExists: source === "draft",
        }),
      ).toBe("ready");
    },
  );

  it("distinguishes bootstrap loading from a missing thread", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: false,
        serverThreadExists: false,
        serverThreadDeleted: false,
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" },
        draftThreadExists: false,
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadExists: false,
        serverThreadDeleted: false,
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" },
        draftThreadExists: false,
      }),
    ).toBe("missing");
    // A link to an environment this app has no connection to never bootstraps.
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: false,
        serverThreadExists: false,
        serverThreadDeleted: false,
        unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
        draftThreadExists: false,
        environmentUnreachable: true,
      }),
    ).toBe("unreachable");
  });

  it("opens an unlisted server thread once its detail arrives, without waiting for the shell", () => {
    const route = {
      bootstrapComplete: isThreadRouteSnapshotAuthoritative("live"),
      serverThreadExists: false,
      serverThreadDeleted: false,
      draftThreadExists: false,
    };

    expect(
      resolveThreadRouteRenderState({
        ...route,
        unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        ...route,
        unlistedThreadDetail: {
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "synchronizing",
        },
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        ...route,
        unlistedThreadDetail: {
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "synchronizing",
          error: Option.some("Connection interrupted"),
        },
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        ...route,
        unlistedThreadDetail: {
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "live",
          data: Option.some(makeThreadProjectionFixture()),
        },
      }),
    ).toBe("ready");
  });

  it.each(["missing", "deleted"] as const)(
    "redirects an unlisted thread only after detail confirms it is %s",
    (outcome) => {
      const route = {
        bootstrapComplete: isThreadRouteSnapshotAuthoritative("live"),
        serverThreadExists: false,
        serverThreadDeleted: false,
        draftThreadExists: false,
      };
      expect(
        resolveThreadRouteRenderState({
          ...route,
          unlistedThreadDetail: {
            ...EMPTY_ENVIRONMENT_THREAD_STATE,
            status: "synchronizing",
          },
        }),
      ).toBe("loading");

      const projection = makeThreadProjectionFixture();
      const removedAt = DateTime.makeUnsafe("2026-01-02T00:00:00Z");
      const detail =
        outcome === "missing"
          ? { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" as const }
          : {
              ...EMPTY_ENVIRONMENT_THREAD_STATE,
              status: "live" as const,
              data: Option.some({
                ...projection,
                thread: {
                  ...projection.thread,
                  deletedAt: removedAt,
                },
              }),
            };
      expect(resolveThreadRouteRenderState({ ...route, unlistedThreadDetail: detail })).toBe(
        "missing",
      );
    },
  );

  it("opens an archived thread from its detail and keeps it mounted across reconnects and stream errors", () => {
    const projection = makeThreadProjectionFixture();
    const archivedProjection = {
      ...projection,
      thread: {
        ...projection.thread,
        archivedAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
      },
    };
    const route = {
      // The active shell snapshot does not list archived threads.
      serverThreadExists: false,
      serverThreadDeleted: false,
      draftThreadExists: false,
    };

    expect(
      resolveThreadRouteRenderState({
        ...route,
        bootstrapComplete: isThreadRouteSnapshotAuthoritative("live"),
        unlistedThreadDetail: {
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "live",
          data: Option.some(archivedProjection),
        },
      }),
    ).toBe("ready");

    // Reconnects drop shell bootstrap and detail status together; cached stream errors keep data.
    for (const status of ["synchronizing", "cached"] as const) {
      expect(
        resolveThreadRouteRenderState({
          ...route,
          bootstrapComplete: isThreadRouteSnapshotAuthoritative("cached"),
          unlistedThreadDetail: {
            ...EMPTY_ENVIRONMENT_THREAD_STATE,
            status,
            error: status === "cached" ? Option.some("Connection interrupted") : Option.none(),
            data: Option.some(archivedProjection),
          },
        }),
      ).toBe("ready");
    }
  });

  it("waits for the live shell before redirecting a deleted thread", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: isThreadRouteSnapshotAuthoritative("cached"),
        serverThreadExists: true,
        serverThreadDeleted: true,
        unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
        draftThreadExists: false,
      }),
    ).toBe("loading");
  });
});

describe("linked thread route", () => {
  async function loadedLinkedMatch(url: string) {
    const root = createRootRoute();
    const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
    const linked = createRoute({
      getParentRoute: () => chat,
      path: "linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
      beforeLoad: ({ params }) => LinkedThreadRoute.options.beforeLoad?.({ params } as never),
    });
    const router = createRouter({
      routeTree: root.addChildren([chat.addChildren([linked])]),
      history: createMemoryHistory({ initialEntries: [url] }),
    });
    await router.load();
    return router.state.matches.at(-1);
  }

  it("shows not found for a blank id segment instead of rendering ids that throw", async () => {
    for (const url of ["/linked/%20/e/t", "/linked/v/%20/t", "/linked/v/e/%20"]) {
      const match = await loadedLinkedMatch(url);
      expect(match?.routeId).toBe(
        "/_chat/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
      );
      expect(match?.status, url).toBe("notFound");
    }
    expect((await loadedLinkedMatch("/linked/v/e/t"))?.status).toBe("success");
  });
});
