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
  resolveThreadArchiveEvidence,
  resolveThreadRouteRenderState,
  resolveThreadRouteTarget,
} from "./threadRoutes";

const archivedAt = DateTime.makeUnsafe("2026-01-02T00:00:00Z");
const active = makeThreadProjectionFixture();
const archived = { ...active, thread: { ...active.thread, archivedAt } };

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
          closeArchived: false,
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
        closeArchived: false,
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadExists: false,
        serverThreadDeleted: false,
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" },
        draftThreadExists: false,
        closeArchived: false,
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
        closeArchived: false,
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
      closeArchived: false,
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
        closeArchived: false,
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
                    thread: { ...projection.thread, deletedAt: archivedAt },
                  }),
                },
        }),
      ).toBe("missing");
    },
  );

  it("opens an archived thread from its conversation, and closes one archived while open", () => {
    const show = (
      status: "cached" | "live",
      detail: Partial<EnvironmentThreadState>,
      closeArchived: boolean,
      environmentUnreachable = false,
    ) =>
      resolveThreadRouteRenderState({
        bootstrapComplete: isThreadRouteSnapshotAuthoritative(status),
        serverThreadExists: false,
        serverThreadDeleted: false,
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, ...detail },
        draftThreadExists: false,
        closeArchived,
        environmentUnreachable,
      });
    const saved = { status: "cached", data: Option.some(active) } as const;
    const savedArchived = { status: "cached", data: Option.some(archived) } as const;
    const liveArchived = { status: "live", data: Option.some(archived) } as const;

    // The saved conversation opens while the list is not live, also across a reconnect.
    expect(show("cached", saved, false)).toBe("ready");
    expect(show("cached", savedArchived, false)).toBe("ready");
    expect(show("live", savedArchived, false)).toBe("ready");
    expect(show("live", liveArchived, false)).toBe("ready");
    // A listed thread of a switched-off environment opens too.
    expect(show("cached", saved, true, true)).toBe("ready");

    expect(show("live", liveArchived, true)).toBe("missing");
    expect(show("cached", savedArchived, true)).toBe("loading");
    expect(show("cached", savedArchived, true, true)).toBe("unreachable");
  });

  it("counts a thread as active or archived only from live state", () => {
    const evidence = (
      status: "cached" | "live",
      shell: { archivedAt: string | null } | null,
      detail: Partial<EnvironmentThreadState> = {},
    ) =>
      resolveThreadArchiveEvidence({
        bootstrapComplete: isThreadRouteSnapshotAuthoritative(status),
        serverThreadShell: shell,
        unlistedThreadDetail: { ...EMPTY_ENVIRONMENT_THREAD_STATE, ...detail },
      });

    expect(evidence("live", { archivedAt: null })).toBe("active");
    // A saved list can predate the archive, and an archive this client asked for is not confirmed.
    expect(evidence("cached", { archivedAt: null })).toBe("unknown");
    expect(evidence("live", { archivedAt: "2026-01-02T00:00:00.000Z" })).toBe("unknown");

    // No row: the family read of a thread the list leaves out can fail while its conversation is live.
    expect(evidence("live", null, { status: "live", data: Option.some(active) })).toBe("active");
    expect(evidence("cached", null, { status: "live", data: Option.some(active) })).toBe("active");
    expect(evidence("live", null, { status: "live", data: Option.some(archived) })).toBe(
      "archived",
    );
    expect(evidence("live", null, { status: "cached", data: Option.some(active) })).toBe("unknown");
    expect(evidence("live", null, { status: "synchronizing", data: Option.some(archived) })).toBe(
      "unknown",
    );
    // Reopened within the retention window: the remembered conversation is still marked live
    // while the archive that happened in between is replayed, so only the confirmed state counts.
    const reopened = { status: "live", retained: true } as const;
    expect(evidence("live", null, { ...reopened, data: Option.some(active) })).toBe("unknown");
    expect(evidence("live", null, { ...reopened, data: Option.some(archived) })).toBe("unknown");
    expect(evidence("live", null)).toBe("unknown");
  });

  it("waits for the live shell before redirecting a deleted thread", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: isThreadRouteSnapshotAuthoritative("cached"),
        serverThreadExists: true,
        serverThreadDeleted: true,
        unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
        draftThreadExists: false,
        closeArchived: false,
      }),
    ).toBe("loading");
  });
});
