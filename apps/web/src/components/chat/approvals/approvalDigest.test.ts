import { describe, expect, it } from "vite-plus/test";

import {
  buildApprovalDigest,
  classifyApprovalRisk,
  describeGroup,
  planTurnSafeEditApprovals,
  SAFE_EDIT_AGENT_DENIAL,
  SAFE_EDIT_BATCH_DECISION,
  type ApprovalDigestEntry,
  type DigestApproval,
  type DigestRequestKind,
} from "./approvalDigest";

function approval(
  requestId: string,
  requestKind: DigestRequestKind,
  overrides: Partial<DigestApproval> = {},
): DigestApproval {
  return {
    requestId,
    requestKind,
    responseCapability: "live",
    ...overrides,
  };
}

function entry(
  requestId: string,
  requestKind: DigestRequestKind,
  turnId: string | null,
  overrides: Partial<DigestApproval> = {},
): ApprovalDigestEntry {
  return { approval: approval(requestId, requestKind, overrides), turnId };
}

describe("buildApprovalDigest", () => {
  it("batches same-class approvals within the turn and summarizes their shared directory", () => {
    const entries = [
      entry("r1", "file-change", "turn-2", { detail: "src/alpha.ts" }),
      entry("r2", "file-change", "turn-2", { detail: "src/beta.ts" }),
      entry("r3", "file-change", "turn-2", { detail: "src/gamma.ts" }),
      entry("r4", "command", "turn-2", { detail: "pnpm test" }),
    ];
    const digest = buildApprovalDigest({
      entries,
      currentTurnId: "turn-2",
      actorRole: "human",
    });

    expect(digest.currentTurnGroups.map((group) => group.key)).toEqual([
      "command",
      "file-change",
    ]);
    expect(describeGroup(digest.currentTurnGroups[1]!)).toBe("3 file writes in src/");
    expect(describeGroup(digest.currentTurnGroups[0]!)).toBe("1 command");
    expect(digest.approvalsThisTurn).toBe(4);
    expect(digest.approvalsTotal).toBe(4);
    expect(digest.batchEligibleCount).toBe(3);
  });

  it("counts other-turn approvals in total but never groups them into this turn", () => {
    const entries = [
      entry("r1", "file-change", "turn-2", { detail: "src/alpha.ts" }),
      entry("old", "file-change", "turn-1", { detail: "src/old.ts" }),
      entry("r4", "command", "turn-2", { detail: "pnpm test" }),
    ];
    const digest = buildApprovalDigest({
      entries,
      currentTurnId: "turn-2",
      actorRole: "human",
    });

    expect(digest.approvalsThisTurn).toBe(2);
    expect(digest.approvalsTotal).toBe(3);
    expect(digest.otherTurnCount).toBe(1);
    expect(digest.currentTurnGroups.flatMap((group) => group.items)).toHaveLength(2);
    expect(digest.batchEligibleCount).toBe(1);
  });

  it("orders items by risk without numerical scores", () => {
    const digest = buildApprovalDigest({
      entries: [
        entry("low", "file-change", "turn-1", { detail: "src/alpha.ts" }),
        entry("high", "file-change", "turn-1", { detail: "rm -rf build/" }),
      ],
      currentTurnId: "turn-1",
      actorRole: "human",
    });
    const group = digest.currentTurnGroups[0]!;
    expect(group.items.map((item) => item.entry.approval.requestId)).toEqual(["high", "low"]);
    expect(group.items.every((item) => ["low", "review", "high"].includes(item.risk.level))).toBe(
      true,
    );
  });
});

describe("planTurnSafeEditApprovals", () => {
  it("plans one-shot accept decisions for low-risk file edits in the current turn only", () => {
    const entries = [
      entry("r1", "file-change", "turn-2", { detail: "src/alpha.ts" }),
      entry("r2", "file-change", "turn-2", { detail: "src/beta.ts" }),
      entry("r3", "file-change", "turn-1", { detail: "src/old.ts" }),
    ];
    const plan = planTurnSafeEditApprovals({ entries, currentTurnId: "turn-2", actorRole: "human" });

    expect(plan.allowed).toBe(true);
    expect(plan.eligibleRequestIds).toEqual(["r1", "r2"]);
    expect(plan.exclusions).toEqual([
      { requestId: "r3", reason: "Belongs to a different turn" },
    ]);
    expect(SAFE_EDIT_BATCH_DECISION).toBe("accept");
    expect(["acceptForSession", "acceptAlways"]).not.toContain(SAFE_EDIT_BATCH_DECISION);
  });

  it("denies every batch when the actor is an agent, even for safe edits", () => {
    const entries = [entry("r1", "file-change", "turn-2", { detail: "src/alpha.ts" })];
    for (const actorRole of ["agent", undefined] as const) {
      const plan = planTurnSafeEditApprovals({
        entries,
        currentTurnId: "turn-2",
        ...(actorRole === undefined ? {} : { actorRole }),
      });
      expect(plan.allowed).toBe(false);
      expect(plan.eligibleRequestIds).toEqual([]);
      expect(plan.reason).toBe(SAFE_EDIT_AGENT_DENIAL);
    }
    expect(
      buildApprovalDigest({ entries, currentTurnId: "turn-2", actorRole: "agent" })
        .batchEligibleCount,
    ).toBe(0);
  });

  it("never batches push-hook prompts, commands, warned, stale, or flagged requests", () => {
    const entries = [
      entry("hooks", "file-change", "turn-2", {
        detail: ".husky/pre-push",
        pushHooks: { branch: "main", files: [], commands: [] },
      }),
      entry("command", "command", "turn-2", { detail: "pnpm publish" }),
      entry("warned", "file-change", "turn-2", {
        detail: "src/alpha.ts",
        options: [{ decision: "acceptForSession", label: "Always allow", warning: "Broad grant" }],
      }),
      entry("stale", "file-change", "turn-2", {
        detail: "src/beta.ts",
        responseCapability: "not_resumable",
      }),
      entry("secret", "file-change", "turn-2", { detail: ".env.production" }),
      entry("older", "file-change", "turn-1", { detail: "src/old.ts" }),
    ];
    const plan = planTurnSafeEditApprovals({ entries, currentTurnId: "turn-2", actorRole: "human" });

    expect(plan.allowed).toBe(true);
    expect(plan.eligibleRequestIds).toEqual([]);
    expect(plan.exclusions.map((exclusion) => exclusion.requestId)).toEqual([
      "hooks",
      "command",
      "warned",
      "stale",
      "secret",
      "older",
    ]);
    expect(plan.exclusions.find((item) => item.requestId === "hooks")?.reason).toMatch(/push hook/i);
  });
});

describe("classifyApprovalRisk", () => {
  const cases: Array<[DigestRequestKind, Partial<DigestApproval>, string]> = [
    ["command", { detail: "pnpm test" }, "high"],
    ["file-change", { pushHooks: {} }, "high"],
    ["file-change", { detail: "rm -rf build/" }, "high"],
    ["permission", {}, "review"],
    ["mcp-elicitation", {}, "review"],
    ["file-change", { detail: "src/auth/session.ts" }, "review"],
    ["file-read", { detail: "src/index.ts" }, "low"],
    ["file-change", { detail: "src/index.ts" }, "low"],
  ];
  it.each(cases)(
    "labels %s with %j as %s",
    (requestKind, overrides, expected) => {
      const result = classifyApprovalRisk(approval("r", requestKind, overrides));
      expect(result.level).toBe(expected);
      expect(result.signals.length).toBeGreaterThan(0);
    },
  );
});
