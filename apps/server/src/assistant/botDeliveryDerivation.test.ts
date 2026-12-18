import { ThreadId, type WorkItem, type WorkItemDelivery } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveDeliveryAttention } from "./botDeliveryDerivation.ts";

const PR = "https://github.com/acme/app/pull/1";
const ISSUE = "https://github.com/acme/app/issues/17";

function workItem(delivery: WorkItemDelivery | undefined): WorkItem {
  return {
    id: "item",
    projectId: "project",
    title: "Ship it",
    description: "",
    constraints: [],
    acceptanceCriteria: [],
    specRevision: 1,
    version: 1,
    status: "in_progress",
    priority: "P2",
    archived: false,
    sources: [],
    executions: [],
    submission: null,
    acceptedAt: null,
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    ...(delivery === undefined ? {} : { delivery }),
  } as unknown as WorkItem;
}

function delivery(overrides: Partial<WorkItemDelivery> = {}): WorkItemDelivery {
  return {
    issue: { provider: "github", id: "17", url: ISSUE, repository: "acme/app" },
    scope: {
      revision: 1,
      confirmedRevision: null,
      requiredPullRequests: [PR],
      changedServices: [],
    },
    evidence: { pullRequests: [], releases: [], planIds: [], anomaly: null },
    ...overrides,
  };
}

describe("deriveDeliveryAttention", () => {
  it("asks both tracks to confirm a scope, and only ONES mentions services", () => {
    const github = deriveDeliveryAttention(workItem(delivery()));
    expect(github?.reason).toBe("needs_confirmation");
    expect(github?.canConfirmScope).toBe(true);
    expect(github?.canRefreshDelivery).toBe(false);
    expect(github?.changedServices).toBe(0);
    expect(github?.summary).not.toMatch(/service|mcm|completion/iu);

    const meituan = deriveDeliveryAttention(
      workItem(
        delivery({
          issue: {
            provider: "meituan",
            id: "123",
            url: "https://mep.example/123",
            repository: "123",
          },
          scope: {
            revision: 1,
            confirmedRevision: null,
            requiredPullRequests: [PR],
            changedServices: [{ appkey: "app", target: "prod", revision: PR }],
          },
        }),
      ),
    );
    expect(meituan?.reason).toBe("needs_confirmation");
    expect(meituan?.changedServices).toBe(1);
    expect(meituan?.summary).toMatch(/service/iu);
  });

  it("waits for an MCM plan only on the ONES track after every PR merges", () => {
    const base = delivery({
      issue: { provider: "meituan", id: "123", url: "https://mep.example/123", repository: "123" },
      scope: {
        revision: 1,
        confirmedRevision: 1,
        requiredPullRequests: [PR],
        changedServices: [{ appkey: "app", target: "prod", revision: PR }],
      },
      evidence: {
        pullRequests: [{ url: PR, merged: true }],
        releases: [],
        planIds: [],
        anomaly: null,
      },
    });
    const attention = deriveDeliveryAttention(workItem(base));
    expect(attention?.reason).toBe("awaiting_plan");
    expect(attention?.canRefreshDelivery).toBe(true);
    expect(attention?.canCreateMcm).toBe(true);
    expect(attention?.canSkipRelease).toBe(true);
    expect(attention?.activeMcmThreadId).toBeUndefined();
    expect(attention?.summary).toMatch(/create an MCM plan/iu);
    expect(attention?.summary).toMatch(/skip release/iu);

    const github = deriveDeliveryAttention(
      workItem({
        ...base,
        issue: { provider: "github", id: "17", url: ISSUE, repository: "acme/app" },
      }),
    );
    expect(github).toBeNull();
  });

  it("hides MCM and skip actions once a task is manually completed", () => {
    const base = delivery({
      issue: { provider: "meituan", id: "123", url: "https://mep.example/123", repository: "123" },
      scope: {
        revision: 1,
        confirmedRevision: 1,
        requiredPullRequests: [PR],
        changedServices: [{ appkey: "app", target: "prod", revision: PR }],
      },
      evidence: {
        pullRequests: [{ url: PR, merged: true }],
        releases: [],
        planIds: [],
        anomaly: null,
      },
    });
    const item = { ...workItem(base), status: "done" } as WorkItem;
    const attention = deriveDeliveryAttention(item);
    expect(attention?.reason).toBe("awaiting_plan");
    expect(attention?.canCreateMcm).toBe(false);
    expect(attention?.canSkipRelease).toBe(false);
  });

  it("points to an active MCM session and hides a skipped release", () => {
    const base = delivery({
      issue: { provider: "meituan", id: "123", url: "https://mep.example/123", repository: "123" },
      scope: {
        revision: 2,
        confirmedRevision: 2,
        requiredPullRequests: [PR],
        changedServices: [{ appkey: "app", target: "prod", revision: PR }],
      },
      evidence: {
        pullRequests: [{ url: PR, merged: true }],
        releases: [],
        planIds: [],
        anomaly: null,
      },
    });
    const threadId = ThreadId.make("mcm-run");
    const item = workItem(base);
    const active = deriveDeliveryAttention({
      ...item,
      executions: [
        {
          deliveryRevision: 2,
          status: "running",
          threadId,
        },
      ] as unknown as WorkItem["executions"],
    });
    expect(active?.reason).toBe("awaiting_plan");
    expect(active?.canCreateMcm).toBe(true);
    expect(active?.canSkipRelease).toBe(true);
    expect(active?.activeMcmThreadId).toBe(threadId);
    expect(active?.summary).toMatch(/open the session/iu);
    expect(active?.summary).toMatch(/skip release/iu);

    const stale = deriveDeliveryAttention({
      ...item,
      executions: [
        {
          deliveryRevision: 1,
          status: "running",
          threadId,
        },
      ] as unknown as WorkItem["executions"],
    });
    expect(stale?.activeMcmThreadId).toBeUndefined();

    const stopped = deriveDeliveryAttention({
      ...item,
      executions: [
        {
          deliveryRevision: 2,
          status: "completed",
          threadId,
        },
      ] as unknown as WorkItem["executions"],
    });
    expect(stopped?.activeMcmThreadId).toBeUndefined();

    expect(deriveDeliveryAttention(workItem({ ...base, releaseSkippedRevision: 2 }))).toBeNull();
  });

  it("names a missing completion state only for ONES", () => {
    const deliveryComplete: WorkItemDelivery = delivery({
      issue: { provider: "meituan", id: "123", url: "https://mep.example/123", repository: "123" },
      scope: {
        revision: 2,
        confirmedRevision: 2,
        requiredPullRequests: [PR],
        changedServices: [{ appkey: "app", target: "prod", revision: PR }],
      },
      evidence: {
        pullRequests: [{ url: PR, merged: true }],
        releases: [{ appkey: "app", target: "prod", revision: PR, planId: "9", completed: true }],
        planIds: [],
        anomaly: null,
      },
      syncError: "The external issue has no completed state.",
    });
    const ones = deriveDeliveryAttention(workItem(deliveryComplete));
    expect(ones?.reason).toBe("missing_completion_state");

    const github = deriveDeliveryAttention(
      workItem({
        ...deliveryComplete,
        issue: { provider: "github", id: "17", url: ISSUE, repository: "acme/app" },
      }),
    );
    expect(github?.reason).toBe("sync_error");
  });

  it("keeps an ordinary sync failure on a DONE-only ONES workflow a real sync error", () => {
    const attention = deriveDeliveryAttention(
      workItem(
        delivery({
          issue: {
            provider: "meituan",
            id: "123",
            url: "https://mep.example/123",
            repository: "123",
          },
          scope: {
            revision: 2,
            confirmedRevision: 2,
            requiredPullRequests: [PR],
            changedServices: [{ appkey: "app", target: "prod", revision: PR }],
          },
          evidence: {
            pullRequests: [{ url: PR, merged: true }],
            releases: [
              { appkey: "app", target: "prod", revision: PR, planId: "9", completed: true },
            ],
            planIds: [],
            anomaly: null,
          },
          // No separate completion state exists on this workflow, and the failure is a
          // rate limit rather than a missing completion state.
          completionState: undefined,
          syncError: "Request failed with status 429 (rate limited).",
        }),
      ),
    );
    expect(attention?.reason).toBe("sync_error");
    expect(attention?.summary).toContain("429");
    expect(attention?.summary).not.toMatch(/completion state/iu);
  });

  it("reports a delivery exception and hides ordinary in-progress states", () => {
    const exception = deriveDeliveryAttention(
      workItem({
        ...delivery(),
        evidence: {
          pullRequests: [],
          releases: [],
          planIds: [],
          anomaly: "MCM rejected the plan",
        },
      }),
    );
    expect(exception?.reason).toBe("delivery_exception");
    expect(exception?.canRefreshDelivery).toBe(true);

    const awaitingMerge = deriveDeliveryAttention(
      workItem(
        delivery({
          scope: {
            revision: 1,
            confirmedRevision: 1,
            requiredPullRequests: [PR],
            changedServices: [],
          },
        }),
      ),
    );
    expect(awaitingMerge).toBeNull();
  });

  it("drops an empty confirmation card and confirms a zero-service ONES scope as PR-only", () => {
    const emptyGithub = deriveDeliveryAttention(
      workItem(
        delivery({
          scope: {
            revision: 1,
            confirmedRevision: null,
            requiredPullRequests: [],
            changedServices: [],
          },
        }),
      ),
    );
    expect(emptyGithub).toBeNull();

    const emptyMeituan = deriveDeliveryAttention(
      workItem(
        delivery({
          issue: {
            provider: "meituan",
            id: "123",
            url: "https://mep.example/123",
            repository: "123",
          },
          scope: {
            revision: 1,
            confirmedRevision: null,
            requiredPullRequests: [],
            changedServices: [],
          },
        }),
      ),
    );
    expect(emptyMeituan).toBeNull();

    const missingServices = deriveDeliveryAttention(
      workItem(
        delivery({
          issue: {
            provider: "meituan",
            id: "123",
            url: "https://mep.example/123",
            repository: "123",
          },
          scope: {
            revision: 1,
            confirmedRevision: null,
            requiredPullRequests: [PR],
            changedServices: [],
          },
        }),
      ),
    );
    expect(missingServices?.reason).toBe("needs_confirmation");
    expect(missingServices?.canConfirmScope).toBe(true);
    expect(missingServices?.requiredPullRequests).toBe(1);
    expect(missingServices?.changedServices).toBe(0);
    expect(missingServices?.summary).toBe(
      "Confirm the delivery scope for #123: 1 required pull request, no MCM services (PR-only delivery).",
    );
    expect(
      deriveDeliveryAttention(
        workItem(
          delivery({
            issue: {
              provider: "meituan",
              id: "123",
              url: "https://mep.example/123",
              repository: "123",
            },
            scope: {
              revision: 1,
              confirmedRevision: 1,
              requiredPullRequests: [PR],
              changedServices: [],
            },
            evidence: {
              pullRequests: [{ url: PR, merged: true }],
              releases: [],
              planIds: [],
              anomaly: null,
            },
          }),
        ),
      ),
    ).toBeNull();
  });

  it("treats an externally done ONES issue as complete while still surfacing sync errors", () => {
    const externalDone = delivery({
      issue: { provider: "meituan", id: "123", url: "https://mep.example/123", repository: "123" },
      scope: {
        revision: 1,
        confirmedRevision: 1,
        requiredPullRequests: [PR],
        changedServices: [{ appkey: "app", target: "prod", revision: PR }],
      },
      evidence: {
        pullRequests: [{ url: PR, merged: true }],
        releases: [],
        planIds: [],
        anomaly: null,
      },
      externalStateCategory: "done",
    });
    expect(deriveDeliveryAttention(workItem(externalDone))).toBeNull();

    const syncFailed = deriveDeliveryAttention(
      workItem({
        ...externalDone,
        syncError: "The external issue has no completed state.",
      }),
    );
    expect(syncFailed?.reason).toBe("sync_error");
    expect(syncFailed?.summary).toContain("completed state");

    const exception = deriveDeliveryAttention(
      workItem({
        ...externalDone,
        evidence: { ...externalDone.evidence, anomaly: "The external issue was reopened." },
      }),
    );
    expect(exception?.reason).toBe("delivery_exception");
  });

  it("closes a fully synced delivery and ignores untracked tasks", () => {
    const closed = deriveDeliveryAttention(
      workItem({
        ...delivery({
          scope: {
            revision: 1,
            confirmedRevision: 1,
            requiredPullRequests: [PR],
            changedServices: [],
          },
          evidence: {
            pullRequests: [{ url: PR, merged: true }],
            releases: [],
            planIds: [],
            anomaly: null,
          },
        }),
        syncedRevision: 1,
      }),
    );
    expect(closed).toBeNull();
    expect(deriveDeliveryAttention(workItem(undefined))).toBeNull();
    expect(
      deriveDeliveryAttention({ ...workItem(delivery()), archived: true } as WorkItem),
    ).toBeNull();
  });
});
