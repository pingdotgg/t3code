import { describe, expect, it } from "@effect/vitest";
import type { DeliveryScope, DeliveryEvidence, WorkItemDelivery } from "@t3tools/contracts";
import {
  decideDelivery,
  isDeliveryCompleteAndSynced,
  isDeliverySynced,
  isReleaseSkipped,
  resolveDeliveryWorkItemStatus,
} from "./deliveryDecision.ts";

const scope: DeliveryScope = {
  revision: 1,
  confirmedRevision: 1,
  requiredPullRequests: [
    "https://github.com/acme/app/pull/1",
    "https://github.com/acme/app/pull/2",
  ],
  changedServices: [
    { appkey: "acme.api", target: "production", revision: "abc123" },
    { appkey: "acme.worker", target: "production", revision: "def456" },
  ],
};
const evidence: DeliveryEvidence = {
  pullRequests: scope.requiredPullRequests.map((url) => ({ url, merged: true })),
  releases: [],
  planIds: [],
  anomaly: null,
};

describe("decideDelivery", () => {
  it("waits for every necessary PR and a current scope confirmation", () => {
    expect(
      decideDelivery("github", scope, { ...evidence, pullRequests: evidence.pullRequests.slice(1) })
        .nextAction,
    ).toBe("none");
    expect(decideDelivery("github", { ...scope, revision: 2 }, evidence).progress).toBe(
      "needs_confirmation",
    );
    expect(
      decideDelivery("github", { ...scope, requiredPullRequests: [] }, evidence).nextAction,
    ).toBe("none");
    expect(decideDelivery("github", scope, evidence).nextAction).toBe("complete_external");
  });

  it("waits for a human release decision after all necessary PRs merge", () => {
    expect(decideDelivery("meituan", scope, { ...evidence, pullRequests: [] }).progress).toBe(
      "awaiting_merge",
    );
    expect(decideDelivery("meituan", scope, evidence)).toEqual({
      progress: "awaiting_plan",
      nextAction: "none",
    });
    expect(decideDelivery("meituan", scope, { ...evidence, planIds: ["123"] })).toEqual({
      progress: "awaiting_release",
      nextAction: "none",
    });
  });

  it("requires this version of every deployment target, not a historical plan", () => {
    const releases = scope.changedServices.map((service) => ({
      ...service,
      planId: "123",
      completed: true,
    }));
    expect(
      decideDelivery("meituan", scope, { ...evidence, releases: [releases[0]!], planIds: ["123"] })
        .progress,
    ).toBe("partially_released");
    expect(
      decideDelivery("meituan", scope, {
        ...evidence,
        releases: releases.map((entry) => ({ ...entry, revision: "old" })),
      }),
    ).toEqual({ progress: "awaiting_release", nextAction: "none" });
    expect(decideDelivery("meituan", scope, { ...evidence, releases }).nextAction).toBe(
      "complete_external",
    );
    expect(
      decideDelivery("meituan", scope, {
        ...evidence,
        releases: releases.map((entry) => ({ ...entry, completed: false })),
      }),
    ).toEqual({ progress: "awaiting_release", nextAction: "none" });
  });

  it("completes a PR-only Meituan delivery only after confirmation and every required PR merges", () => {
    const prOnlyScope: DeliveryScope = { ...scope, changedServices: [] };
    expect(
      decideDelivery("meituan", { ...prOnlyScope, confirmedRevision: null }, evidence),
    ).toEqual({ progress: "needs_confirmation", nextAction: "none" });
    expect(decideDelivery("meituan", prOnlyScope, { ...evidence, pullRequests: [] })).toEqual({
      progress: "awaiting_merge",
      nextAction: "none",
    });
    expect(decideDelivery("meituan", prOnlyScope, evidence, "todo")).toEqual({
      progress: "delivery_complete",
      nextAction: "complete_external",
    });
  });

  it("blocks completion for an anomaly and never automatically reopens", () => {
    expect(
      decideDelivery("github", scope, { ...evidence, anomaly: "Deployment rolled back" }),
    ).toEqual({ progress: "delivery_exception", nextAction: "none" });
  });

  it("treats an externally completed ONES issue as complete without creating MCM plans", () => {
    expect(decideDelivery("meituan", scope, evidence, "done")).toEqual({
      progress: "delivery_complete",
      nextAction: "none",
    });
    expect(decideDelivery("meituan", scope, { ...evidence, planIds: ["123"] }, "done")).toEqual({
      progress: "delivery_complete",
      nextAction: "none",
    });
    const releases = scope.changedServices.map((service) => ({
      ...service,
      planId: "123",
      completed: true,
    }));
    expect(
      decideDelivery(
        "meituan",
        scope,
        { ...evidence, releases: [releases[0]!], planIds: ["123"] },
        "done",
      ),
    ).toEqual({ progress: "delivery_complete", nextAction: "none" });
  });

  it("still completes an externally done ONES issue once every service is released", () => {
    const releases = scope.changedServices.map((service) => ({
      ...service,
      planId: "123",
      completed: true,
    }));
    expect(decideDelivery("meituan", scope, { ...evidence, releases }, "done")).toEqual({
      progress: "delivery_complete",
      nextAction: "complete_external",
    });
  });

  it("keeps waiting for a human action while the ONES issue is todo or doing", () => {
    for (const stateCategory of ["todo", "doing"] as const)
      expect(decideDelivery("meituan", scope, evidence, stateCategory)).toEqual({
        progress: "awaiting_plan",
        nextAction: "none",
      });
  });

  it("completes an explicitly skipped release after merge and confirmation", () => {
    for (const planIds of [[], ["123"]] as const)
      expect(
        decideDelivery("meituan", scope, { ...evidence, planIds: [...planIds] }, "todo", {
          releaseSkipped: true,
        }),
      ).toEqual({ progress: "delivery_complete", nextAction: "complete_external" });
    const releases = scope.changedServices.map((service) => ({
      ...service,
      planId: "123",
      completed: true,
    }));
    expect(
      decideDelivery(
        "meituan",
        scope,
        { ...evidence, releases: [releases[0]!], planIds: ["123"] },
        "todo",
        { releaseSkipped: true },
      ),
    ).toEqual({ progress: "delivery_complete", nextAction: "complete_external" });
    expect(
      decideDelivery("meituan", scope, { ...evidence, pullRequests: [] }, "todo", {
        releaseSkipped: true,
      }),
    ).toEqual({ progress: "awaiting_merge", nextAction: "none" });
    expect(
      decideDelivery("meituan", { ...scope, confirmedRevision: null }, evidence, "todo", {
        releaseSkipped: true,
      }),
    ).toEqual({ progress: "needs_confirmation", nextAction: "none" });
    expect(
      decideDelivery("meituan", scope, { ...evidence, anomaly: "Deployment rolled back" }, "todo", {
        releaseSkipped: true,
      }),
    ).toEqual({ progress: "delivery_exception", nextAction: "none" });
  });

  it("judges sync from syncedRevision or an externally done issue without a reopen request", () => {
    expect(isDeliverySynced({ scope, externalStateCategory: "done" }, "delivery_complete")).toBe(
      true,
    );
    expect(
      isDeliverySynced(
        {
          scope,
          externalStateCategory: "done",
          reopenRequest: { scopeRevision: scope.revision, state: "open" },
        },
        "delivery_complete",
      ),
    ).toBe(false);
    expect(isDeliverySynced({ scope, externalStateCategory: "todo" }, "delivery_complete")).toBe(
      false,
    );
    expect(isDeliverySynced({ scope, externalStateCategory: "done" }, "awaiting_plan")).toBe(false);
    expect(isDeliverySynced({ scope, syncedRevision: scope.revision }, "awaiting_plan")).toBe(true);
  });
});

describe("isReleaseSkipped", () => {
  it("matches only the current scope revision", () => {
    expect(isReleaseSkipped({ scope, releaseSkippedRevision: 1 })).toBe(true);
    expect(isReleaseSkipped({ scope, releaseSkippedRevision: 2 })).toBe(false);
    expect(isReleaseSkipped({ scope })).toBe(false);
  });
});

const delivery = (overrides: Partial<WorkItemDelivery> = {}): WorkItemDelivery => ({
  issue: {
    provider: "github",
    repository: "acme/app",
    id: "1",
    url: "https://github.com/acme/app/issues/1",
  },
  scope,
  evidence,
  syncedRevision: 1,
  externalStateCategory: "done",
  ...overrides,
});

describe("isDeliveryCompleteAndSynced", () => {
  it("requires a complete, synced delivery without sync errors or anomalies", () => {
    expect(isDeliveryCompleteAndSynced(delivery())).toBe(true);
    expect(isDeliveryCompleteAndSynced(delivery({ syncError: "Transient error" }))).toBe(false);
    expect(
      isDeliveryCompleteAndSynced(
        delivery({ evidence: { ...evidence, anomaly: "Deployment rolled back" } }),
      ),
    ).toBe(false);
    expect(
      isDeliveryCompleteAndSynced(
        delivery({ syncedRevision: undefined, externalStateCategory: "todo" }),
      ),
    ).toBe(false);
  });

  it("counts a skipped release as complete once synced", () => {
    const skipped = delivery({
      issue: {
        provider: "meituan",
        repository: "123",
        id: "1",
        url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/1",
      },
      syncedRevision: scope.revision,
      externalStateCategory: "todo",
      releaseSkippedRevision: scope.revision,
    });
    expect(isDeliveryCompleteAndSynced(skipped)).toBe(true);
    expect(isDeliveryCompleteAndSynced({ ...skipped, syncedRevision: undefined })).toBe(false);
  });
});

describe("resolveDeliveryWorkItemStatus", () => {
  const item = (
    overrides: Partial<{
      status: "todo" | "in_progress" | "in_review" | "done";
      archived: boolean;
      acceptedAt: string | null;
    }> = {},
  ) => ({
    status: "in_progress" as const,
    archived: false,
    acceptedAt: null,
    ...overrides,
  });

  it("closes an open work item when delivery is complete and synced", () => {
    expect(resolveDeliveryWorkItemStatus(item({ status: "todo" }), delivery())).toBe("done");
    expect(resolveDeliveryWorkItemStatus(item(), delivery())).toBe("done");
  });

  it("leaves incomplete or archived items unchanged", () => {
    expect(
      resolveDeliveryWorkItemStatus(
        item(),
        delivery({ evidence: { ...evidence, pullRequests: [] } }),
      ),
    ).toBe("in_progress");
    expect(
      resolveDeliveryWorkItemStatus(item({ archived: true, status: "todo" }), delivery()),
    ).toBe("todo");
  });

  it("rolls back an automatically closed item when the delivery is no longer complete or synced", () => {
    expect(
      resolveDeliveryWorkItemStatus(
        item({ status: "done" }),
        delivery({ evidence: { ...evidence, anomaly: "Deployment rolled back" } }),
      ),
    ).toBe("in_progress");
    expect(
      resolveDeliveryWorkItemStatus(
        item({ status: "done" }),
        delivery({ scope: { ...scope, confirmedRevision: null } }),
      ),
    ).toBe("in_progress");
    expect(
      resolveDeliveryWorkItemStatus(
        item({ status: "done" }),
        delivery({ syncedRevision: undefined, externalStateCategory: "todo" }),
      ),
    ).toBe("in_progress");
  });

  it("keeps an automatically closed item done during a transient sync error", () => {
    expect(
      resolveDeliveryWorkItemStatus(
        item({ status: "done" }),
        delivery({ syncError: "Transient MCM timeout" }),
      ),
    ).toBe("done");
  });

  it("never rolls back a manually accepted work item", () => {
    expect(
      resolveDeliveryWorkItemStatus(
        item({ status: "done", acceptedAt: "2026-12-01T00:00:00.000Z" }),
        delivery({ evidence: { ...evidence, anomaly: "Deployment rolled back" } }),
      ),
    ).toBe("done");
  });
});
