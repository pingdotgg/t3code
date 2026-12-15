import { describe, expect, it } from "@effect/vitest";
import {
  AgentProfileId,
  EnvironmentId,
  ThreadId,
  type McpAuditRecord,
  type McpPolicyConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as McpApprovalService from "./McpApprovalService.ts";
import * as McpAuditStore from "./McpAuditStore.ts";
import * as McpPolicyService from "./McpPolicyService.ts";

const envId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("thread-gov-1");
const profileId = AgentProfileId.make("reviewer");

const basePolicyContext: McpPolicyService.McpPolicyContext = {
  toolName: "pull_request_merge",
  toolGroup: "pullRequests",
  externalServer: false,
  agentProfileId: profileId,
  initiator: "user",
  runtimeMode: "approval-required",
  sandboxed: true,
  environmentId: envId,
};

const makeGovernanceLayer = () => {
  const auditLayer = McpAuditStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
  const approvalLayer = McpApprovalService.layer.pipe(Layer.provideMerge(auditLayer));
  return Layer.mergeAll(McpPolicyService.layer, approvalLayer);
};

describe("McpPolicyService", () => {
  it.effect("enforces Deny > Ask > Allow ordering and built-in safety baseline", () =>
    Effect.gen(function* () {
      const policy = yield* McpPolicyService.McpPolicyService;

      const config: McpPolicyConfig = {
        mode: "enforce",
        rules: [
          {
            id: "allow-pr",
            effect: "allow",
            toolPattern: "pull_request_*",
          },
          {
            id: "ask-pr-merge",
            effect: "ask",
            toolPattern: "pull_request_merge",
          },
          {
            id: "deny-pr-merge-unattended",
            effect: "deny",
            toolPattern: "pull_request_merge",
            initiators: ["scheduled"],
          },
          {
            id: "allow-schedule-all",
            effect: "allow",
            toolPattern: "schedule_*",
          },
        ],
      };

      // Deny beats Ask and Allow.
      const denied = policy.evaluatePolicy(config, {
        ...basePolicyContext,
        initiator: "scheduled",
      });
      expect(denied.decision).toBe("deny");
      expect(denied.effectiveAction).toBe("deny");
      expect(denied.matchedRuleId).toBe("deny-pr-merge-unattended");

      // Ask beats Allow when Deny does not match.
      const asked = policy.evaluatePolicy(config, {
        ...basePolicyContext,
        initiator: "user",
      });
      expect(asked.decision).toBe("ask");
      expect(asked.effectiveAction).toBe("ask");
      expect(asked.matchedRuleId).toBe("ask-pr-merge");

      // Built-in deny for schedule_task from scheduled initiator cannot be overridden by allow.
      const selfSpawn = policy.evaluatePolicy(config, {
        ...basePolicyContext,
        toolName: "schedule_task",
        initiator: "scheduled",
      });
      expect(selfSpawn.decision).toBe("deny");
      expect(selfSpawn.effectiveAction).toBe("deny");

      // Built-in ask for external MCP server on unattended initiator.
      const externalUnattended = policy.evaluatePolicy(
        { mode: "enforce", rules: [] },
        {
          ...basePolicyContext,
          toolName: "github_list_repos",
          externalServer: true,
          initiator: "workflow",
        },
      );
      expect(externalUnattended.decision).toBe("ask");
      expect(externalUnattended.effectiveAction).toBe("ask");

      // Built-in ask for high-impact mutations on unattended initiator.
      const highImpactUnattended = policy.evaluatePolicy(
        { mode: "enforce", rules: [] },
        {
          ...basePolicyContext,
          toolName: "delete_scheduled_task",
          initiator: "delegated",
        },
      );
      expect(highImpactUnattended.decision).toBe("ask");

      for (const botMutation of ["bot_create", "bot_update"] as const) {
        for (const initiator of ["user", "peer", "scheduled"] as const) {
          const botHighImpact = policy.evaluatePolicy(
            { mode: "enforce", rules: [] },
            {
              ...basePolicyContext,
              toolName: botMutation,
              initiator,
            },
          );
          expect(botHighImpact.decision).toBe("ask");
          expect(botHighImpact.matchedRuleId).toBe("builtin:ask-bot-mutation");
        }
      }

      // Explicit allow overrides built-in ask.
      const overriddenBuiltInAsk = policy.evaluatePolicy(
        {
          mode: "enforce",
          rules: [
            {
              id: "allow-external-github",
              effect: "allow",
              toolPattern: "github_*",
              externalServer: true,
            },
          ],
        },
        {
          ...basePolicyContext,
          toolName: "github_list_repos",
          externalServer: true,
          initiator: "workflow",
        },
      );
      expect(overriddenBuiltInAsk.decision).toBe("allow");
      expect(overriddenBuiltInAsk.matchedRuleId).toBe("allow-external-github");
    }).pipe(Effect.provide(McpPolicyService.layer)),
  );

  it.effect("fails closed when any rule has a malformed pattern", () =>
    Effect.gen(function* () {
      const policy = yield* McpPolicyService.McpPolicyService;

      const malformedConfig: McpPolicyConfig = {
        mode: "enforce",
        rules: [
          {
            id: "broken-regex",
            effect: "allow",
            toolPattern: "[unclosed-glob",
          },
        ],
      };

      const result = policy.evaluatePolicy(malformedConfig, basePolicyContext);
      expect(result.decision).toBe("deny");
      expect(result.effectiveAction).toBe("deny");
      expect(result.reason).toBe("malformed_policy_fail_closed");
    }).pipe(Effect.provide(McpPolicyService.layer)),
  );

  it.effect("supports dry-run mode and whatIfReplay comparisons", () =>
    Effect.gen(function* () {
      const policy = yield* McpPolicyService.McpPolicyService;

      const dryRunConfig: McpPolicyConfig = {
        mode: "dry-run",
        rules: [
          {
            id: "deny-merge",
            effect: "deny",
            toolPattern: "pull_request_merge",
          },
        ],
      };

      const dryEval = policy.evaluatePolicy(dryRunConfig, basePolicyContext);
      expect(dryEval.dryRun).toBe(true);
      expect(dryEval.decision).toBe("deny");
      expect(dryEval.wouldHaveBeen).toBe("deny");
      expect(dryEval.effectiveAction).toBe("allow");

      const enforceEval = policy.evaluatePolicy(
        { ...dryRunConfig, mode: "enforce" },
        basePolicyContext,
      );
      expect(enforceEval.dryRun).toBe(false);
      expect(enforceEval.effectiveAction).toBe("deny");

      const auditRecords: ReadonlyArray<McpAuditRecord> = [
        {
          auditId: "aud-1",
          attemptId: "att-1",
          occurredAt: "2026-11-28T10:00:00.000Z",
          threadId,
          agentProfileId: profileId,
          initiator: "user",
          toolName: "pull_request_merge",
          externalServer: false,
          decision: "allow",
          matchedRuleId: null,
          outcome: "allowed",
          redactedArgsPreview: "{}",
          reason: null,
        },
        {
          auditId: "aud-2",
          attemptId: "att-2",
          occurredAt: "2026-11-28T10:05:00.000Z",
          threadId,
          agentProfileId: profileId,
          initiator: "user",
          toolName: "read_file",
          externalServer: false,
          decision: "allow",
          matchedRuleId: null,
          outcome: "allowed",
          redactedArgsPreview: "{}",
          reason: null,
        },
      ];

      const replay = policy.whatIfReplay({ ...dryRunConfig, mode: "enforce" }, auditRecords);
      expect(replay).toHaveLength(2);
      expect(replay[0]).toMatchObject({
        auditId: "aud-1",
        previousDecision: "allow",
        newDecision: "deny",
        matchedRuleId: "deny-merge",
        wouldChange: true,
      });
      expect(replay[1]).toMatchObject({
        auditId: "aud-2",
        previousDecision: "allow",
        newDecision: "allow",
        wouldChange: false,
      });
    }).pipe(Effect.provide(McpPolicyService.layer)),
  );
});

describe("McpAuditStore", () => {
  it("redacts sensitive keys, token-shaped values, and truncates previews to 1024 chars", () => {
    const preview = McpAuditStore.redactArgsPreview({
      repo: "t3code",
      apiKey: "plain-secret-value",
      nested: {
        authHeader: "Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig7890",
        password: "hunter2",
        cookie: "session=xyz",
        credential: "cred-123",
        safeNote: "token leaked sk-proj-9876543210abcdef and ghp_abcdefghijklmnopqrstuvwxyz1234",
      },
    });

    expect(preview).not.toContain("plain-secret-value");
    expect(preview).not.toContain("hunter2");
    expect(preview).not.toContain("session=xyz");
    expect(preview).not.toContain("cred-123");
    expect(preview).not.toContain("sk-proj-9876543210abcdef");
    expect(preview).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234");
    expect(preview).toContain("[REDACTED]");
    expect(preview).toContain("t3code");

    const hugePreview = McpAuditStore.redactArgsPreview({ payload: "x".repeat(4_000) });
    expect(hugePreview.length).toBeLessThanOrEqual(1024);
  });

  it.effect("persists, queries with pagination/filters, and prunes audit rows", () =>
    Effect.gen(function* () {
      const store = yield* McpAuditStore.McpAuditStore;

      yield* store.recordAttempt({
        auditId: "a1",
        attemptId: "att-1",
        occurredAt: "2026-11-28T08:00:00.000Z",
        threadId,
        agentProfileId: profileId,
        initiator: "user",
        toolName: "pull_request_merge",
        externalServer: false,
        decision: "ask",
        matchedRuleId: "r1",
        outcome: "ask_pending",
        redactedArgsPreview: "{}",
        reason: "requires approval",
      });
      yield* store.recordAttempt({
        auditId: "a2",
        attemptId: "att-2",
        occurredAt: "2026-11-28T09:00:00.000Z",
        threadId,
        agentProfileId: profileId,
        initiator: "workflow",
        toolName: "github_create_issue",
        externalServer: true,
        decision: "allow",
        matchedRuleId: null,
        outcome: "allowed",
        redactedArgsPreview: "{}",
        reason: null,
      });
      yield* store.recordAttempt({
        auditId: "a3",
        attemptId: "att-3",
        occurredAt: "2026-11-28T10:00:00.000Z",
        threadId,
        agentProfileId: profileId,
        initiator: "user",
        toolName: "pull_request_merge",
        externalServer: false,
        decision: "ask",
        matchedRuleId: "r1",
        outcome: "executed",
        redactedArgsPreview: "{}",
        reason: null,
      });

      const page1 = yield* store.queryAudit({ limit: 2 });
      expect(page1.map((r) => r.auditId)).toEqual(["a3", "a2"]);
      expect(page1[1]?.externalServer).toBe(true);

      const page2 = yield* store.queryAudit({
        limit: 10,
        cursorOccurredAt: page1[1]!.occurredAt,
      });
      expect(page2.map((r) => r.auditId)).toEqual(["a1"]);

      const filtered = yield* store.queryAudit({
        limit: 10,
        toolName: "pull_request_merge",
        outcome: "executed",
      });
      expect(filtered.map((r) => r.auditId)).toEqual(["a3"]);

      const pruned = yield* store.pruneOlderThan("2026-11-28T08:30:00.000Z", 1);
      expect(pruned).toBe(2);
      const remaining = yield* store.queryAudit({ limit: 10 });
      expect(remaining.map((r) => r.auditId)).toEqual(["a3"]);
    }).pipe(Effect.provide(McpAuditStore.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
  );
});

describe("McpApprovalService", () => {
  const baseNow = 1_795_867_200_000;

  it("produces deterministic canonicalJson and actionHash regardless of key order", () => {
    const hashA = McpApprovalService.computeActionHash({
      toolName: "pull_request_merge",
      scopeKey: "repo:t3code",
      params: { b: 2, a: { y: true, x: "hi" } },
    });
    const hashB = McpApprovalService.computeActionHash({
      toolName: "pull_request_merge",
      scopeKey: "repo:t3code",
      params: { a: { x: "hi", y: true }, b: 2 },
    });
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
  });

  it.effect("Negative control 1: tampered action_hash in DB refuses execution", () =>
    Effect.gen(function* () {
      const approvals = yield* McpApprovalService.McpApprovalService;
      const sql = yield* SqlClient.SqlClient;

      const created = yield* approvals.createApprovalRequest({
        threadId,
        agentProfileId: profileId,
        initiator: "workflow",
        toolName: "pull_request_merge",
        scopeKey: "repo:t3code#pr-42",
        params: { prNumber: 42, method: "squash" },
        why: "All CI checks passed and reviewer approved.",
        counterArgument: "Merging triggers production deployment pipeline immediately.",
        matchedRuleId: "builtin:ask-high-impact-unattended",
        nowMs: baseNow,
      });

      yield* approvals.decideApproval({
        approvalId: created.approvalId,
        decision: "approve",
        nowMs: baseNow + 1_000,
      });

      // Tamper with stored action_hash directly in SQLite.
      yield* sql`UPDATE mcp_approvals SET action_hash = ${"0".repeat(64)} WHERE approval_id = ${created.approvalId}`;

      const execCount = yield* Ref.make(0);
      const exit = yield* Effect.exit(
        approvals.consumeAndExecute({
          approvalId: created.approvalId,
          verifyLiveScope: () => Effect.succeed(true),
          executeStoredParams: () => Ref.update(execCount, (n) => n + 1),
          nowMs: baseNow + 2_000,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* Ref.get(execCount)).toBe(0);

      const updated = yield* approvals.getApproval(created.approvalId);
      expect(updated?.status).toBe("refused_at_execution");
    }).pipe(Effect.provide(makeGovernanceLayer())),
  );

  it.effect("Negative control 2: revoked live scope refuses execution even after approval", () =>
    Effect.gen(function* () {
      const approvals = yield* McpApprovalService.McpApprovalService;

      const created = yield* approvals.createApprovalRequest({
        threadId,
        agentProfileId: profileId,
        initiator: "delegated",
        toolName: "delete_scheduled_task",
        scopeKey: "task:nightly-cleanup",
        params: { taskId: "nightly-cleanup" },
        why: "Task superseded by new workflow.",
        counterArgument: "Deleting removes scheduled safety sweeps if new workflow fails.",
        nowMs: baseNow,
      });

      yield* approvals.decideApproval({
        approvalId: created.approvalId,
        decision: "approve",
        nowMs: baseNow + 1_000,
      });

      const execCount = yield* Ref.make(0);
      const exit = yield* Effect.exit(
        approvals.consumeAndExecute({
          approvalId: created.approvalId,
          verifyLiveScope: () => Effect.succeed(false),
          executeStoredParams: () => Ref.update(execCount, (n) => n + 1),
          nowMs: baseNow + 2_000,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* Ref.get(execCount)).toBe(0);

      const updated = yield* approvals.getApproval(created.approvalId);
      expect(updated?.status).toBe("refused_at_execution");
    }).pipe(Effect.provide(makeGovernanceLayer())),
  );

  it.effect(
    "Negative control 3: concurrent consumeAndExecute (5 parallel fibers) executes exactly once",
    () =>
      Effect.gen(function* () {
        const approvals = yield* McpApprovalService.McpApprovalService;

        const created = yield* approvals.createApprovalRequest({
          threadId,
          agentProfileId: profileId,
          initiator: "workflow",
          toolName: "pull_request_merge",
          scopeKey: "repo:t3code#pr-99",
          params: { prNumber: 99, method: "squash" },
          why: "Release PR ready to land.",
          counterArgument: "Double-merging or concurrent race could corrupt release state.",
          nowMs: baseNow,
        });

        yield* approvals.decideApproval({
          approvalId: created.approvalId,
          decision: "approve",
          nowMs: baseNow + 1_000,
        });

        const execCount = yield* Ref.make(0);
        const receivedParams = yield* Ref.make<unknown>(null);

        const exits = yield* Effect.all(
          Array.from({ length: 5 }, (_, index) =>
            Effect.exit(
              approvals.consumeAndExecute({
                approvalId: created.approvalId,
                verifyLiveScope: () => Effect.succeed(true),
                executeStoredParams: (params) =>
                  Effect.gen(function* () {
                    yield* Ref.update(execCount, (n) => n + 1);
                    yield* Ref.set(receivedParams, params);
                    return `winner-${index}`;
                  }),
                nowMs: baseNow + 2_000,
              }),
            ),
          ),
          { concurrency: "unbounded" },
        );

        const successes = exits.filter(Exit.isSuccess);
        const failures = exits.filter(Exit.isFailure);
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(4);
        expect(yield* Ref.get(execCount)).toBe(1);
        expect(yield* Ref.get(receivedParams)).toEqual({ prNumber: 99, method: "squash" });

        const finalRow = yield* approvals.getApproval(created.approvalId);
        expect(finalRow?.status).toBe("executed");
        expect(finalRow?.executedAt).not.toBeNull();
      }).pipe(Effect.provide(makeGovernanceLayer())),
  );

  it.effect(
    "Negative control 4: injected McpAuditStore failure aborts execution (audit-before-act)",
    () => {
      const failingAuditLayer = Layer.succeed(
        McpAuditStore.McpAuditStore,
        McpAuditStore.McpAuditStore.of({
          recordAttempt: () =>
            Effect.fail(
              new McpAuditStore.McpAuditStoreError({
                operation: "recordAttempt",
                cause: new Error("disk full"),
              }),
            ),
          queryAudit: () => Effect.succeed([]),
          pruneOlderThan: () => Effect.succeed(0),
        }),
      );

      const layer = McpApprovalService.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(Sqlite.layerMemory, failingAuditLayer)),
      );

      return Effect.gen(function* () {
        const approvals = yield* McpApprovalService.McpApprovalService;

        const created = yield* approvals.createApprovalRequest({
          threadId,
          agentProfileId: profileId,
          initiator: "workflow",
          toolName: "pull_request_merge",
          scopeKey: "repo:t3code#pr-100",
          params: { prNumber: 100 },
          why: "Merge approved PR.",
          counterArgument: "Running without an audit trail violates accountability.",
          nowMs: baseNow,
        });

        yield* approvals.decideApproval({
          approvalId: created.approvalId,
          decision: "approve",
          nowMs: baseNow + 1_000,
        });

        const execCount = yield* Ref.make(0);
        const exit = yield* Effect.exit(
          approvals.consumeAndExecute({
            approvalId: created.approvalId,
            verifyLiveScope: () => Effect.succeed(true),
            executeStoredParams: () => Ref.update(execCount, (n) => n + 1),
            nowMs: baseNow + 2_000,
          }),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* Ref.get(execCount)).toBe(0);

        // Row must NOT be marked executed when audit failed before claim.
        const row = yield* approvals.getApproval(created.approvalId);
        expect(row?.status).toBe("approved");
        expect(row?.executedAt).toBeNull();
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "Negative control 5: expired approval (>24h) refused and empty counterArgument/why rejected",
    () =>
      Effect.gen(function* () {
        const approvals = yield* McpApprovalService.McpApprovalService;

        const missingCounterExit = yield* Effect.exit(
          approvals.createApprovalRequest({
            threadId,
            agentProfileId: profileId,
            initiator: "workflow",
            toolName: "pull_request_merge",
            scopeKey: "repo:t3code#pr-101",
            params: { prNumber: 101 },
            why: "Looks good.",
            counterArgument: "   ",
            nowMs: baseNow,
          }),
        );
        expect(Exit.isFailure(missingCounterExit)).toBe(true);

        const missingWhyExit = yield* Effect.exit(
          approvals.createApprovalRequest({
            threadId,
            agentProfileId: profileId,
            initiator: "workflow",
            toolName: "pull_request_merge",
            scopeKey: "repo:t3code#pr-101",
            params: { prNumber: 101 },
            why: "",
            counterArgument: "Might break staging.",
            nowMs: baseNow,
          }),
        );
        expect(Exit.isFailure(missingWhyExit)).toBe(true);

        // Expired before decision (>24h).
        const pendingExpired = yield* approvals.createApprovalRequest({
          threadId,
          agentProfileId: profileId,
          initiator: "workflow",
          toolName: "pull_request_merge",
          scopeKey: "repo:t3code#pr-102",
          params: { prNumber: 102 },
          why: "Merge PR.",
          counterArgument: "May conflict with release branch.",
          nowMs: baseNow,
        });

        const decideExpiredExit = yield* Effect.exit(
          approvals.decideApproval({
            approvalId: pendingExpired.approvalId,
            decision: "approve",
            nowMs: baseNow + 24 * 3600_000 + 1,
          }),
        );
        expect(Exit.isFailure(decideExpiredExit)).toBe(true);
        expect((yield* approvals.getApproval(pendingExpired.approvalId))?.status).toBe("expired");

        // Approved within window, then expired before execution (>24h).
        const approvedExpired = yield* approvals.createApprovalRequest({
          threadId,
          agentProfileId: profileId,
          initiator: "workflow",
          toolName: "pull_request_merge",
          scopeKey: "repo:t3code#pr-103",
          params: { prNumber: 103 },
          why: "Merge PR.",
          counterArgument: "Stale approval could execute against drifted head.",
          nowMs: baseNow,
        });

        yield* approvals.decideApproval({
          approvalId: approvedExpired.approvalId,
          decision: "approve",
          nowMs: baseNow + 1_000,
        });

        const execCount = yield* Ref.make(0);
        const execExpiredExit = yield* Effect.exit(
          approvals.consumeAndExecute({
            approvalId: approvedExpired.approvalId,
            verifyLiveScope: () => Effect.succeed(true),
            executeStoredParams: () => Ref.update(execCount, (n) => n + 1),
            nowMs: baseNow + 24 * 3600_000 + 1,
          }),
        );
        expect(Exit.isFailure(execExpiredExit)).toBe(true);
        expect(yield* Ref.get(execCount)).toBe(0);
        expect((yield* approvals.getApproval(approvedExpired.approvalId))?.status).toBe("expired");
      }).pipe(Effect.provide(makeGovernanceLayer())),
  );

  it.effect(
    "M1/M2 regressions: redacts request_secret.value, refuses queueing inline secret values, classifies attachments & sandboxed context",
    () =>
      Effect.gen(function* () {
        const approvals = yield* McpApprovalService.McpApprovalService;

        // Opaque password in request_secret.value must be redacted on write AND when reading legacy rows.
        const opaquePassword = "CorrectHorseBatteryStaple99!";
        const preview = McpAuditStore.redactArgsPreview(
          { key: "DB_PASS", value: opaquePassword, label: "Primary DB" },
          "request_secret",
        );
        expect(preview).not.toContain(opaquePassword);
        expect(preview).toContain('"[REDACTED]"');
        expect(preview).toContain("Primary DB");

        const legacyRead = McpAuditStore.redactStoredPreview(
          JSON.stringify({ key: "DB_PASS", value: opaquePassword, label: "Legacy" }),
          "request_secret",
        );
        expect(legacyRead).not.toContain(opaquePassword);
        expect(legacyRead).toContain('"[REDACTED]"');
        expect(
          McpAuditStore.redactStoredPreview(`{"value":"${opaquePassword}...`, "request_secret"),
        ).toBe("[REDACTED]");

        // Queueing request_secret with an inline credential value must fail closed.
        const inlineSecretExit = yield* Effect.exit(
          approvals.createApprovalRequest({
            threadId,
            agentProfileId: profileId,
            initiator: "delegated",
            toolName: "request_secret",
            scopeKey: "mcp:request_secret",
            params: { key: "DB_PASS", value: opaquePassword },
            why: "Need DB password stored.",
            counterArgument: "Storing plaintext secret in approval table leaks credentials.",
            nowMs: baseNow,
          }),
        );
        expect(Exit.isFailure(inlineSecretExit)).toBe(true);

        // Attachment tool classification & sandboxed context helper.
        expect(McpPolicyService.toolGroupForMcpTool("mn_thread_send_attachments")).toBe(
          "attachment",
        );
        expect(
          McpPolicyService.isSandboxedPolicyContext({
            sandboxProfile: "workspace-isolated",
            runtimeMode: "full-access",
          }),
        ).toBe(true);
        expect(
          McpPolicyService.isSandboxedPolicyContext({
            sandboxProfile: "host-full",
            runtimeMode: "approval-required",
          }),
        ).toBe(true);
        expect(
          McpPolicyService.isSandboxedPolicyContext({
            sandboxProfile: "host-full",
            runtimeMode: "full-access",
          }),
        ).toBe(false);
      }).pipe(Effect.provide(makeGovernanceLayer())),
  );
});
