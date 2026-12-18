import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectClaimedStudioThreadKeys,
  selectVisibleStudioSidebarThreads,
  sortStudioSidebarThreads,
} from "./studioThreads";

const ENV = EnvironmentId.make("env-local");
const STUDIO_ID = ProjectId.make("proj-studio");
const CODING_ID = ProjectId.make("proj-coding");
const MAIN_ID = ThreadId.make("thread-studio-main");
const PROVIDER_ID = ProviderInstanceId.make("provider-default");

function makeRuntime(
  status: NonNullable<EnvironmentThreadShell["runtime"]>["status"] = "idle",
): NonNullable<EnvironmentThreadShell["runtime"]> {
  return {
    status,
    activeRunId: null,
    providerInstanceId: PROVIDER_ID,
    providerName: null,
    lastError: null,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
}

function makeThread(
  id: string,
  overrides: Partial<
    Pick<
      EnvironmentThreadShell,
      | "projectId"
      | "updatedAt"
      | "hasPendingApprovals"
      | "hasPendingUserInput"
      | "runtime"
      | "settledAt"
      | "lineage"
    >
  > = {},
): Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "projectId"
  | "updatedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "runtime"
  | "settledAt"
  | "lineage"
> {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    environmentId: ENV,
    projectId: overrides.projectId ?? STUDIO_ID,
    updatedAt: overrides.updatedAt ?? "2026-12-18T00:00:00.000Z",
    hasPendingApprovals: overrides.hasPendingApprovals ?? false,
    hasPendingUserInput: overrides.hasPendingUserInput ?? false,
    runtime: overrides.runtime ?? makeRuntime("idle"),
    settledAt: overrides.settledAt ?? null,
    lineage: overrides.lineage ?? {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
}

describe("studioThreads sidebar helpers", () => {
  it("claims Studio main chats, direct children, and cross-project delegated children", () => {
    const main = makeThread(MAIN_ID, { projectId: STUDIO_ID });
    const directChild = makeThread("thread-direct", { projectId: STUDIO_ID });
    const delegatedCodingChild = makeThread("thread-delegated", {
      projectId: CODING_ID,
      lineage: {
        rootThreadId: MAIN_ID,
        parentThreadId: MAIN_ID,
        relationshipToParent: "subagent",
      },
    });
    const regularCodingThread = makeThread("thread-regular", { projectId: CODING_ID });

    const claimed = collectClaimedStudioThreadKeys(
      [{ environmentId: ENV, id: STUDIO_ID, studioMainThreadId: MAIN_ID }],
      [main, directChild, delegatedCodingChild, regularCodingThread],
    );

    expect(claimed).toEqual(
      [
        scopedThreadKey(scopeThreadRef(ENV, MAIN_ID)),
        scopedThreadKey(scopeThreadRef(ENV, directChild.id)),
        scopedThreadKey(scopeThreadRef(ENV, delegatedCodingChild.id)),
      ].toSorted(),
    );
  });

  it("orders needs-you and active threads ahead of idle and resolved threads", () => {
    const resolved = makeThread("t-resolved", {
      updatedAt: "2026-12-18T05:00:00.000Z",
      settledAt: "2026-12-18T05:00:00.000Z",
    });
    const idleOld = makeThread("t-idle-old", { updatedAt: "2026-12-18T01:00:00.000Z" });
    const idleNew = makeThread("t-idle-new", { updatedAt: "2026-12-18T04:00:00.000Z" });
    const active = makeThread("t-active", {
      updatedAt: "2026-12-18T02:00:00.000Z",
      runtime: makeRuntime("running"),
    });
    const needsYou = makeThread("t-needs-you", {
      updatedAt: "2026-12-18T00:30:00.000Z",
      hasPendingUserInput: true,
    });

    const sorted = sortStudioSidebarThreads([resolved, idleOld, idleNew, active, needsYou]);
    expect(sorted.map((t) => t.id)).toEqual([
      "t-needs-you",
      "t-active",
      "t-idle-new",
      "t-idle-old",
      "t-resolved",
    ]);
  });

  it("caps overflow while never hiding active, needs-you, or currently open threads", () => {
    const threads = sortStudioSidebarThreads([
      makeThread("t-needs", { hasPendingApprovals: true, updatedAt: "2026-12-18T01:00:00.000Z" }),
      makeThread("t-active", {
        runtime: makeRuntime("running"),
        updatedAt: "2026-12-18T02:00:00.000Z",
      }),
      makeThread("t-idle-1", { updatedAt: "2026-12-18T06:00:00.000Z" }),
      makeThread("t-idle-2", { updatedAt: "2026-12-18T05:00:00.000Z" }),
      makeThread("t-idle-3", { updatedAt: "2026-12-18T04:00:00.000Z" }),
      makeThread("t-resolved-open", {
        settledAt: "2026-12-18T03:00:00.000Z",
        updatedAt: "2026-12-18T03:00:00.000Z",
      }),
      makeThread("t-resolved-hidden", {
        settledAt: "2026-12-18T02:00:00.000Z",
        updatedAt: "2026-12-18T02:00:00.000Z",
      }),
    ]);

    const { visible, hiddenCount } = selectVisibleStudioSidebarThreads(threads, {
      expandedAll: false,
      activeThreadKey: scopedThreadKey(scopeThreadRef(ENV, ThreadId.make("t-resolved-open"))),
      defaultLimit: 4,
    });

    expect(visible.map((t) => t.id)).toEqual([
      "t-needs",
      "t-active",
      "t-idle-1",
      "t-resolved-open",
    ]);
    expect(hiddenCount).toBe(3);
  });
});
