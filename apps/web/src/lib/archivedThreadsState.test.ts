import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveOffShellVisibility } from "./archivedThreadsState";

const ENV = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-archived");
const PARENT_ID = ThreadId.make("thread-parent");
const REF = scopeThreadRef(ENV, THREAD_ID);
const AT = DateTime.makeUnsafe("2026-01-02T00:00:00Z");

const baseThread = {
  archivedAt: AT,
  forkedFrom: null,
  lineage: {
    rootThreadId: THREAD_ID,
    parentThreadId: null,
    relationshipToParent: null,
  },
  tags: [] as ReadonlyArray<string>,
};

describe("resolveOffShellVisibility", () => {
  it("stays blocked and pending before server config loads on cold start", () => {
    expect(
      resolveOffShellVisibility({
        ref: REF,
        configLoaded: false,
        hidingAnywhere: false,
        hiddenKeys: new Set(),
        hiddenTags: null,
        detailStatus: "cached",
        detailError: null,
        thread: { ...baseThread, tags: ["secret"] },
        parentKey: null,
        parentShellPresent: false,
      }),
    ).toEqual({ blocked: true, pending: true, error: null });
  });

  it("allows cached detail once config confirms recording mode is off", () => {
    expect(
      resolveOffShellVisibility({
        ref: REF,
        configLoaded: true,
        hidingAnywhere: false,
        hiddenKeys: new Set(),
        hiddenTags: null,
        detailStatus: "cached",
        detailError: null,
        thread: baseThread,
        parentKey: null,
        parentShellPresent: false,
      }),
    ).toEqual({ blocked: false, pending: false, error: null });
  });

  it("requires live detail for off-shell children and stays fail-closed when the active parent is absent", () => {
    const parentKey = threadKey(scopeThreadRef(ENV, PARENT_ID));
    const childThread = {
      ...baseThread,
      lineage: {
        rootThreadId: PARENT_ID,
        parentThreadId: PARENT_ID,
        relationshipToParent: "subagent" as const,
      },
    };
    expect(
      resolveOffShellVisibility({
        ref: REF,
        configLoaded: true,
        hidingAnywhere: true,
        hiddenKeys: new Set(),
        hiddenTags: ["secret"],
        detailStatus: "cached",
        detailError: null,
        thread: childThread,
        parentKey,
        parentShellPresent: true,
      }),
    ).toEqual({ blocked: true, pending: true, error: null });

    expect(
      resolveOffShellVisibility({
        ref: REF,
        configLoaded: true,
        hidingAnywhere: true,
        hiddenKeys: new Set(),
        hiddenTags: ["secret"],
        detailStatus: "live",
        detailError: null,
        thread: childThread,
        parentKey,
        parentShellPresent: true,
      }),
    ).toEqual({ blocked: false, pending: false, error: null });

    expect(
      resolveOffShellVisibility({
        ref: REF,
        configLoaded: true,
        hidingAnywhere: true,
        hiddenKeys: new Set(),
        hiddenTags: ["secret"],
        detailStatus: "live",
        detailError: null,
        thread: childThread,
        parentKey,
        parentShellPresent: false,
      }),
    ).toEqual({ blocked: true, pending: false, error: null });
  });

  it("checks root thread tags directly when live and blocks hidden tags immediately", () => {
    expect(
      resolveOffShellVisibility({
        ref: REF,
        configLoaded: true,
        hidingAnywhere: true,
        hiddenKeys: new Set(),
        hiddenTags: ["secret"],
        detailStatus: "live",
        detailError: null,
        thread: { ...baseThread, tags: ["secret"] },
        parentKey: null,
        parentShellPresent: false,
      }),
    ).toEqual({ blocked: true, pending: false, error: null });

    expect(
      resolveOffShellVisibility({
        ref: REF,
        configLoaded: true,
        hidingAnywhere: true,
        hiddenKeys: new Set(),
        hiddenTags: ["secret"],
        detailStatus: "live",
        detailError: null,
        thread: { ...baseThread, tags: ["public"] },
        parentKey: null,
        parentShellPresent: false,
      }),
    ).toEqual({ blocked: false, pending: false, error: null });
  });

  it("surfaces lookup errors instead of marking a thread excluded", () => {
    expect(
      resolveOffShellVisibility({
        ref: REF,
        configLoaded: true,
        hidingAnywhere: true,
        hiddenKeys: new Set(),
        hiddenTags: ["secret"],
        detailStatus: "cached",
        detailError: "connection dropped",
        thread: baseThread,
        parentKey: null,
        parentShellPresent: false,
      }),
    ).toEqual({ blocked: true, pending: false, error: "connection dropped" });
  });
});
