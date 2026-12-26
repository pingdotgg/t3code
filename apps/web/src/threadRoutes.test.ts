import { describe, expect, it } from "vite-plus/test";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  ThreadSyncError,
} from "@t3tools/client-runtime/state/threads";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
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
          closesWhenArchived: false,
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
        closesWhenArchived: false,
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadExists: false,
        serverThreadDeleted: false,
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" },
        draftThreadExists: false,
        closesWhenArchived: false,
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
        closesWhenArchived: false,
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
      closesWhenArchived: false,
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
          error: Option.some(new ThreadSyncError({ detail: "Connection interrupted" })),
        },
      }),
    ).toBe("failed");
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
        closesWhenArchived: false,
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
      expect(
        resolveThreadRouteRenderState({
          ...route,
          unlistedThreadDetail:
            outcome === "missing"
              ? { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" }
              : {
                  ...EMPTY_ENVIRONMENT_THREAD_STATE,
                  status: "live",
                  data: Option.some({
                    ...projection,
                    thread: { ...projection.thread, deletedAt: removedAt },
                  }),
                },
        }),
      ).toBe("missing");
    },
  );

  it("keeps an archived thread open through a resync, unless archiving it closes the view", () => {
    const projection = makeThreadProjectionFixture();
    const archived = Option.some({
      ...projection,
      thread: { ...projection.thread, archivedAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z") },
    });
    const show = (
      detail: Partial<EnvironmentThreadState>,
      shellStatus: "live" | "synchronizing" = "live",
      closesWhenArchived = false,
    ) =>
      resolveThreadRouteRenderState({
        bootstrapComplete: isThreadRouteSnapshotAuthoritative(shellStatus),
        serverThreadExists: false,
        serverThreadDeleted: false,
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, data: archived, ...detail },
        draftThreadExists: false,
        closesWhenArchived,
      });
    const error = Option.some(new ThreadSyncError({ detail: "Connection interrupted" }));

    expect(show({ status: "live" })).toBe("ready");
    // The thread's own stream resumes, then the whole environment reconnects.
    expect(show({ status: "synchronizing" })).toBe("ready");
    expect(show({ status: "cached", error })).toBe("ready");
    expect(show({ status: "synchronizing" }, "synchronizing")).toBe("ready");
    expect(show({ status: "deleted", data: Option.none() })).toBe("missing");

    expect(show({ status: "live" }, "live", true)).toBe("missing");
  });

  it("opens a thread the saved list left out from its saved conversation while the list is not live", () => {
    const projection = makeThreadProjectionFixture();
    const removedAt = DateTime.makeUnsafe("2026-01-02T00:00:00Z");
    const show = (detail: Partial<EnvironmentThreadState>, environmentUnreachable = false) =>
      resolveThreadRouteRenderState({
        bootstrapComplete: isThreadRouteSnapshotAuthoritative("cached"),
        serverThreadExists: false,
        serverThreadDeleted: false,
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, ...detail },
        draftThreadExists: false,
        closesWhenArchived: false,
        environmentUnreachable,
      });
    const saved = { status: "cached", data: Option.some(projection) } as const;
    const savedArchived = {
      status: "cached",
      data: Option.some({ ...projection, thread: { ...projection.thread, archivedAt: removedAt } }),
    } as const;

    expect(show(saved)).toBe("ready");
    // A listed thread of a switched-off environment opens too.
    expect(show(saved, true)).toBe("ready");
    expect(show(savedArchived)).toBe("ready");
    expect(show(savedArchived, true)).toBe("ready");
  });

  it("waits for the live shell before redirecting a deleted thread", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: isThreadRouteSnapshotAuthoritative("cached"),
        serverThreadExists: true,
        serverThreadDeleted: true,
        unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
        draftThreadExists: false,
        closesWhenArchived: false,
      }),
    ).toBe("loading");
  });
});
