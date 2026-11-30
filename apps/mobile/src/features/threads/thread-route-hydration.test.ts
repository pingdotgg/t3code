import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  threadDetailErrorIsCurrent,
  threadRouteIsHydrating,
  threadRouteConnectionWait,
  threadRouteOpensDraft,
  threadUnavailableReason,
} from "./thread-route-hydration";

const settled = {
  isLoadingConnections: false,
  environmentRegistered: true,
  localCacheRead: true,
  connectionState: "connected" as const,
  shellStatus: "live" as const,
  shellHasError: false,
  detailStatus: "live" as const,
  detailHasError: false,
};

describe("threadRouteIsHydrating", () => {
  it("waits for shell and thread detail hydration", () => {
    expect(threadRouteIsHydrating({ ...settled, shellStatus: "synchronizing" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, shellStatus: "empty" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "synchronizing" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "empty" })).toBe(true);
  });

  it("waits for the local cache before trusting an offline connection", () => {
    const offline = {
      ...settled,
      connectionState: "offline" as const,
      detailStatus: "empty" as const,
    };
    expect(threadRouteIsHydrating({ ...offline, localCacheRead: false })).toBe(true);
    expect(threadRouteIsHydrating(offline)).toBe(false);
    expect(threadRouteIsHydrating({ ...offline, connectionState: "reconnecting" })).toBe(false);
    expect(threadRouteIsHydrating({ ...offline, connectionState: "connecting" })).toBe(true);
    expect(
      threadRouteIsHydrating({ ...offline, localCacheRead: false, environmentRegistered: false }),
    ).toBe(false);
  });

  it("stops waiting once an empty detail has an actionable outcome", () => {
    expect(
      threadRouteIsHydrating({
        ...settled,
        shellStatus: "empty",
        shellHasError: true,
        detailStatus: "deleted",
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        detailStatus: "empty",
        detailHasError: true,
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "available",
        detailStatus: "empty",
      }),
    ).toBe(false);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "deleted" })).toBe(false);
  });

  it("prioritizes terminal outcomes over unrelated hydration", () => {
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "reconnecting",
        shellStatus: "synchronizing",
        detailStatus: "deleted",
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "reconnecting",
        shellStatus: "synchronizing",
        detailHasError: true,
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "offline",
        shellStatus: "synchronizing",
        detailStatus: "synchronizing",
      }),
    ).toBe(false);
  });
});

describe("threadRouteOpensDraft", () => {
  it("keeps the route while an unreachable environment may still deliver the thread", () => {
    expect(threadRouteOpensDraft({ detailStatus: "empty", threadWasShown: false })).toBe(false);
  });

  it("opens a draft once a thread the route showed is deleted", () => {
    expect(threadRouteOpensDraft({ detailStatus: "deleted", threadWasShown: true })).toBe(true);
  });
});

describe("threadDetailErrorIsCurrent", () => {
  const oldError = Option.some("Could not synchronize the thread.");

  it("ignores the error a thread kept from before the connection came back", () => {
    const detailHasError = threadDetailErrorIsCurrent({
      connectionState: "connected",
      error: oldError,
      errorBeforeConnected: oldError,
    });
    expect(detailHasError).toBe(false);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "empty", detailHasError })).toBe(
      true,
    );
  });

  it("counts an error the live connection reported", () => {
    expect(
      threadDetailErrorIsCurrent({
        connectionState: "connected",
        error: Option.some("Could not synchronize the thread."),
        errorBeforeConnected: oldError,
      }),
    ).toBe(true);
    expect(
      threadDetailErrorIsCurrent({
        connectionState: "reconnecting",
        error: oldError,
        errorBeforeConnected: oldError,
      }),
    ).toBe(true);
  });
});

describe("threadRouteConnectionWait", () => {
  const input = { environmentActive: true, detailStatus: "empty" as const };

  it("waits while an attempt runs and shows unreachable once one fails", () => {
    expect(threadRouteConnectionWait({ ...input, connectionState: "connecting" })).toBe(
      "connecting",
    );
    expect(threadRouteConnectionWait({ ...input, connectionState: "error" })).toBe("unreachable");
    expect(threadRouteConnectionWait({ ...input, connectionState: "reconnecting" })).toBe(
      "unreachable",
    );
  });

  it("stops waiting when retrying cannot bring the thread", () => {
    expect(threadRouteConnectionWait({ ...input, connectionState: "unsupported" })).toBeNull();
    expect(
      threadRouteConnectionWait({ ...input, environmentActive: false, connectionState: "error" }),
    ).toBeNull();
    expect(
      threadRouteConnectionWait({ ...input, detailStatus: "deleted", connectionState: "error" }),
    ).toBeNull();
  });
});

describe("threadUnavailableReason", () => {
  const input = {
    environmentRegistered: true,
    environmentEnabled: true,
    connectionState: "connected" as const,
  };

  it("says why the thread can't open", () => {
    expect(threadUnavailableReason(input)).toBe("missing");
    expect(threadUnavailableReason({ ...input, environmentRegistered: false })).toBe(
      "unknown-environment",
    );
    expect(threadUnavailableReason({ ...input, environmentEnabled: false })).toBe("switched-off");
    expect(threadUnavailableReason({ ...input, connectionState: "unsupported" })).toBe(
      "unsupported",
    );
  });
});
