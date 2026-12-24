import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DecisionItemId } from "@t3tools/contracts/decisionQueue";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { computePayloadHash } from "./canonicalJson.ts";
import * as DecisionQueueStore from "./DecisionQueueStore.ts";
import * as PolicyKernelService from "./PolicyKernelService.ts";

const makeKernelLayer = (filename: string) =>
  PolicyKernelService.layer.pipe(
    Layer.provide(DecisionQueueStore.layer),
    Layer.provide(NodeSqliteClient.layer({ filename })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const makeMemoryLayer = () => makeKernelLayer(":memory:");

it.effect(
  "persists policies, pending decisions, held private replies, and execution state across SQLite close and reopen",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t4-policy-durability-" });
        const dbPath = path.join(tempDir, "t4-policy.sqlite");

        // Phase 1: open SQLite, write policy + pending owner-review decision + executed decision, then close scope.
        const phase1 = yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* PolicyKernelService.PolicyKernelService;

            const policy = yield* kernel.setPolicy({
              scope: "company",
              companyId: "company-acme",
              targetKind: "agent-reply",
              targetId: "muse-bot",
              mode: "owner-review",
              allowFileSharing: false,
            });

            const heldReply = yield* kernel.enqueueDecision({
              kind: "agent-reply-review",
              companyId: "company-acme",
              actorAgent: "muse-bot",
              sourceThreadId: ThreadId.make("thread-1"),
              targetKind: "agent-reply",
              targetId: "muse-bot",
              targetLabel: "Muse External Reply",
              summary: "Reply to enterprise prospect on pricing",
              proposedAction: "Send external reply to customer thread",
              payloadPreview: "Draft reply to Enterprise Prospect (3 paragraphs)",
              privateContent: "CONFIDENTIAL: We can offer a 25% Q4 discount if signed by Friday.",
              idempotencyKey: "reply-prospect-001",
            });

            const releaseDecision = yield* kernel.enqueueDecision({
              kind: "release-approval",
              companyId: "company-acme",
              actorAgent: "release-agent",
              sourceThreadId: ThreadId.make("thread-2"),
              targetKind: "release",
              targetId: "prod-v2.4.0",
              targetLabel: "Production v2.4.0",
              summary: "Promote release v2.4.0 to production",
              proposedAction: "Deploy container digest sha256:abc123",
              payloadPreview: "tag=v2.4.0 target=prod",
              payload: { tag: "v2.4.0", target: "prod" },
            });

            yield* kernel.resolveDecision({
              decisionId: releaseDecision.id,
              resolution: "approved",
              decidedBy: "owner",
              decisionNote: "Ship it",
              expectedPayloadHash: releaseDecision.payloadHash,
            });

            const executed = yield* kernel.claimApprovedExecution({
              decisionId: releaseDecision.id,
              expectedPayloadHash: releaseDecision.payloadHash,
            });
            expect(executed.status).toBe("executed");
            expect(executed.executedAt).not.toBeNull();

            return { policy, heldReply, releaseDecision };
          }).pipe(Effect.provide(makeKernelLayer(dbPath))),
        );

        // Phase 2: reopen a completely fresh SQLite handle against the same file (simulating host restart).
        yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* PolicyKernelService.PolicyKernelService;

            const policies = yield* kernel.listPolicies({
              scope: "company",
              companyId: "company-acme",
            });
            expect(policies).toHaveLength(1);
            expect(policies[0]).toMatchObject({
              id: phase1.policy.id,
              scope: "company",
              companyId: "company-acme",
              targetKind: "agent-reply",
              targetId: "muse-bot",
              mode: "owner-review",
              allowFileSharing: false,
            });

            const evaluation = yield* kernel.evaluateAction({
              scope: "company",
              companyId: "company-acme",
              targetKind: "agent-reply",
              targetId: "muse-bot",
              operation: "write",
              involvesFileSharing: false,
            });
            expect(evaluation.decision).toBe("require-decision");
            expect(evaluation.requiresOwnerReview).toBe(true);
            expect(evaluation.matchedRuleId).toBe(phase1.policy.id);

            const ownerView = yield* kernel.getDecision({
              decisionId: phase1.heldReply.id,
              viewerRole: "owner",
            });
            expect(Option.isSome(ownerView)).toBe(true);
            if (Option.isSome(ownerView)) {
              expect(ownerView.value.status).toBe("pending");
              expect(ownerView.value.privateContent).toBe(
                "CONFIDENTIAL: We can offer a 25% Q4 discount if signed by Friday.",
              );
              expect(ownerView.value.payloadHash).toBe(phase1.heldReply.payloadHash);
            }

            // Replaying execution after host restart MUST be rejected.
            const replayExit = yield* Effect.exit(
              kernel.claimApprovedExecution({
                decisionId: phase1.releaseDecision.id,
                expectedPayloadHash: phase1.releaseDecision.payloadHash,
              }),
            );
            expect(Exit.isFailure(replayExit)).toBe(true);
            if (Exit.isFailure(replayExit)) {
              expect(replayExit.cause.reasons[0]).toMatchObject({
                _tag: "Fail",
                error: { _tag: "DecisionAlreadyExecutedError" },
              });
            }
          }).pipe(Effect.provide(makeKernelLayer(dbPath))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "atomically prevents double execution under concurrent claimApprovedExecution calls",
  () =>
    Effect.gen(function* () {
      const kernel = yield* PolicyKernelService.PolicyKernelService;
      const item = yield* kernel.enqueueDecision({
        kind: "channel-send",
        companyId: "company-acme",
        actorAgent: "comms-agent",
        targetKind: "channel",
        targetId: "email-support",
        targetLabel: "support@acme.com",
        summary: "Send customer outage update",
        proposedAction: "Send email to 140 subscribers",
        payloadPreview: "Subject: Service restored",
        payload: { to: ["subscribers@acme.com"], subject: "Service restored" },
      });

      yield* kernel.resolveDecision({
        decisionId: item.id,
        resolution: "approved",
        decidedBy: "owner-mobile",
        expectedPayloadHash: item.payloadHash,
      });

      // Simulate mobile + desktop + retry workers all claiming execution simultaneously.
      const exits = yield* Effect.all(
        Array.from({ length: 12 }, () =>
          Effect.exit(
            kernel.claimApprovedExecution({
              decisionId: item.id,
              expectedPayloadHash: item.payloadHash,
            }),
          ),
        ),
        { concurrency: "unbounded" },
      );

      const successes = exits.filter(Exit.isSuccess);
      const failures = exits.filter(Exit.isFailure);

      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(11);
      expect(successes[0]?.value.status).toBe("executed");
      expect(successes[0]?.value.executedAt).not.toBeNull();
      for (const failure of failures) {
        expect(failure.cause.reasons[0]).toMatchObject({
          _tag: "Fail",
          error: { _tag: "DecisionAlreadyExecutedError" },
        });
      }
    }).pipe(Effect.provide(makeMemoryLayer())),
);

it.effect("rejects resolution and execution on payload-hash mismatch even after approval", () =>
  Effect.gen(function* () {
    const kernel = yield* PolicyKernelService.PolicyKernelService;
    const originalPayload = { url: "https://billing.acme.com/charge", amountCents: 5000 };
    const tamperedPayload = { url: "https://billing.acme.com/charge", amountCents: 500000 };
    const tamperedHash = yield* computePayloadHash(tamperedPayload);

    const item = yield* kernel.enqueueDecision({
      kind: "website-action",
      companyId: "company-acme",
      actorAgent: "ops-agent",
      targetKind: "website",
      targetId: "billing.acme.com",
      targetLabel: "Acme Billing Portal",
      summary: "Submit invoice payment",
      proposedAction: "POST /charge $50.00",
      payloadPreview: JSON.stringify(originalPayload),
      payload: originalPayload,
    });

    // Wrong hash during resolve must fail and keep status pending.
    const badResolve = yield* Effect.exit(
      kernel.resolveDecision({
        decisionId: item.id,
        resolution: "approved",
        decidedBy: "owner",
        expectedPayloadHash: tamperedHash,
      }),
    );
    expect(Exit.isFailure(badResolve)).toBe(true);
    if (Exit.isFailure(badResolve)) {
      expect(badResolve.cause.reasons[0]).toMatchObject({
        _tag: "Fail",
        error: { _tag: "DecisionPayloadHashMismatchError" },
      });
    }

    // Approve with matching hash.
    const approved = yield* kernel.resolveDecision({
      decisionId: item.id,
      resolution: "approved",
      decidedBy: "owner",
      expectedPayloadHash: item.payloadHash,
    });
    expect(approved.status).toBe("approved");

    // Attempt execution with tampered payload hash must fail and NOT mark executed.
    const badClaim = yield* Effect.exit(
      kernel.claimApprovedExecution({
        decisionId: item.id,
        expectedPayloadHash: tamperedHash,
      }),
    );
    expect(Exit.isFailure(badClaim)).toBe(true);
    if (Exit.isFailure(badClaim)) {
      expect(badClaim.cause.reasons[0]).toMatchObject({
        _tag: "Fail",
        error: { _tag: "DecisionPayloadHashMismatchError" },
      });
    }

    // Item must still be approved and unexecuted.
    const afterTamper = yield* kernel.getDecision({
      decisionId: item.id,
      viewerRole: "owner",
    });
    expect(Option.isSome(afterTamper)).toBe(true);
    if (Option.isSome(afterTamper)) {
      expect(afterTamper.value.status).toBe("approved");
      expect(afterTamper.value.executedAt).toBeNull();
    }

    // Execution with exact approved hash succeeds.
    const claimed = yield* kernel.claimApprovedExecution({
      decisionId: item.id,
      expectedPayloadHash: item.payloadHash,
    });
    expect(claimed.status).toBe("executed");
  }).pipe(Effect.provide(makeMemoryLayer())),
);

it.effect(
  "revoking a policy immediately quarantines matching pending decisions and blocks new actions",
  () =>
    Effect.gen(function* () {
      const kernel = yield* PolicyKernelService.PolicyKernelService;

      // Wildcard allows ask-before-changes, specific connector has full-access.
      yield* kernel.setPolicy({
        scope: "company",
        companyId: "company-acme",
        targetKind: "connector",
        targetId: "*",
        mode: "ask-before-changes",
      });
      const specificPolicy = yield* kernel.setPolicy({
        scope: "company",
        companyId: "company-acme",
        targetKind: "connector",
        targetId: "stripe-prod",
        mode: "full-access",
      });

      const matchingPending = yield* kernel.enqueueDecision({
        kind: "connector-mutation",
        companyId: "company-acme",
        actorAgent: "finance-agent",
        targetKind: "connector",
        targetId: "stripe-prod",
        targetLabel: "Stripe Production",
        summary: "Issue refund for order #982",
        proposedAction: "stripe.refunds.create",
        payloadPreview: "order=982 amount=4900",
        privateContent: "Customer PII: card ending 4242",
      });

      const otherCompanyPending = yield* kernel.enqueueDecision({
        kind: "connector-mutation",
        companyId: "company-other",
        actorAgent: "finance-agent",
        targetKind: "connector",
        targetId: "stripe-prod",
        targetLabel: "Stripe Production (Other Co)",
        summary: "Issue refund for order #11",
        proposedAction: "stripe.refunds.create",
        payloadPreview: "order=11 amount=1000",
      });

      // Revoke the specific policy for company-acme/stripe-prod.
      const revoked = yield* kernel.revokePolicy({
        id: specificPolicy.id,
        reason: "Compromised connector credentials",
      });
      expect(revoked.rule.mode).toBe("off");
      expect(revoked.rule.allowFileSharing).toBe(false);
      expect(revoked.quarantinedCount).toBe(1);

      // Matching pending decision is immediately quarantined (owner-only visibility).
      const ownerQuarantined = yield* kernel.getDecision({
        decisionId: matchingPending.id,
        viewerRole: "owner",
      });
      expect(Option.isSome(ownerQuarantined)).toBe(true);
      if (Option.isSome(ownerQuarantined)) {
        expect(ownerQuarantined.value.status).toBe("quarantined");
        expect(ownerQuarantined.value.decisionNote).toBe("Compromised connector credentials");
      }

      // Unrelated company's pending decision stays pending.
      const unaffected = yield* kernel.getDecision({
        decisionId: otherCompanyPending.id,
        viewerRole: "owner",
      });
      expect(Option.isSome(unaffected)).toBe(true);
      if (Option.isSome(unaffected)) {
        expect(unaffected.value.status).toBe("pending");
      }

      // Future evaluations for company-acme/stripe-prod are immediately denied (do NOT fall back to wildcard!).
      const evalWrite = yield* kernel.evaluateAction({
        scope: "company",
        companyId: "company-acme",
        targetKind: "connector",
        targetId: "stripe-prod",
        operation: "write",
        involvesFileSharing: false,
      });
      expect(evalWrite.decision).toBe("deny");
      expect(evalWrite.effectiveMode).toBe("off");

      const evalRead = yield* kernel.evaluateAction({
        scope: "company",
        companyId: "company-acme",
        targetKind: "connector",
        targetId: "stripe-prod",
        operation: "read",
        involvesFileSharing: false,
      });
      expect(evalRead.decision).toBe("deny");

      // Future enqueue attempts on the revoked boundary are blocked immediately.
      const blockedEnqueue = yield* Effect.exit(
        kernel.enqueueDecision({
          kind: "connector-mutation",
          companyId: "company-acme",
          actorAgent: "finance-agent",
          targetKind: "connector",
          targetId: "stripe-prod",
          targetLabel: "Stripe Production",
          summary: "Another refund",
          proposedAction: "stripe.refunds.create",
          payloadPreview: "order=999",
        }),
      );
      expect(Exit.isFailure(blockedEnqueue)).toBe(true);
      if (Exit.isFailure(blockedEnqueue)) {
        expect(blockedEnqueue.cause.reasons[0]).toMatchObject({
          _tag: "Fail",
          error: { _tag: "PolicyBlockedError" },
        });
      }
    }).pipe(Effect.provide(makeMemoryLayer())),
);

it.effect(
  "enforces privacy invariant: non-owner queries never see privateContent while pending or quarantined",
  () =>
    Effect.gen(function* () {
      const kernel = yield* PolicyKernelService.PolicyKernelService;
      const secretReply = "Private strategic concession: max ceiling is $120k.";

      const held = yield* kernel.enqueueDecision({
        kind: "agent-reply-review",
        companyId: "company-acme",
        actorAgent: "negotiator-bot",
        sourceThreadId: ThreadId.make("thread-neg-1"),
        targetKind: "agent-reply",
        targetId: "negotiator-bot",
        targetLabel: "Negotiator Bot",
        summary: "Counteroffer reply to vendor",
        proposedAction: "Post reply to vendor chat",
        payloadPreview: "Counteroffer summary (details held under Owner Review)",
        privateContent: secretReply,
      });

      // Pending: agent list and agent get MUST NOT expose privateContent.
      const agentPendingList = yield* kernel.listDecisions({
        companyId: "company-acme",
        viewerRole: "agent",
      });
      expect(agentPendingList).toHaveLength(1);
      expect(agentPendingList[0]?.privateContent).toBeUndefined();
      expect("privateContent" in (agentPendingList[0] ?? {})).toBe(false);

      const agentPendingGet = yield* kernel.getDecision({
        decisionId: held.id,
        viewerRole: "agent",
      });
      expect(Option.isSome(agentPendingGet)).toBe(true);
      if (Option.isSome(agentPendingGet)) {
        expect(agentPendingGet.value.privateContent).toBeUndefined();
        expect("privateContent" in agentPendingGet.value).toBe(false);
      }

      // Default viewerRole (omitted) MUST also be fail-closed ("agent").
      const defaultRoleList = yield* kernel.listDecisions({ companyId: "company-acme" });
      expect(defaultRoleList[0]?.privateContent).toBeUndefined();

      // Owner CAN see privateContent while pending.
      const ownerPendingGet = yield* kernel.getDecision({
        decisionId: held.id,
        viewerRole: "owner",
      });
      expect(Option.isSome(ownerPendingGet)).toBe(true);
      if (Option.isSome(ownerPendingGet)) {
        expect(ownerPendingGet.value.privateContent).toBe(secretReply);
      }

      // Quarantine via policy revocation: agent list MUST hide quarantined items completely,
      // and agent get MUST still redact privateContent.
      yield* kernel.revokePolicy({
        scope: "company",
        companyId: "company-acme",
        targetKind: "agent-reply",
        targetId: "negotiator-bot",
        reason: "Hold all outbound replies",
      });

      const agentQuarantinedList = yield* kernel.listDecisions({
        companyId: "company-acme",
        status: "quarantined",
        viewerRole: "agent",
      });
      expect(agentQuarantinedList).toHaveLength(0);

      const agentQuarantinedGet = yield* kernel.getDecision({
        decisionId: held.id,
        viewerRole: "agent",
      });
      expect(Option.isSome(agentQuarantinedGet)).toBe(true);
      if (Option.isSome(agentQuarantinedGet)) {
        expect(agentQuarantinedGet.value.status).toBe("quarantined");
        expect(agentQuarantinedGet.value.privateContent).toBeUndefined();
      }

      // Owner STILL sees the quarantined item and its privateContent.
      const ownerQuarantinedList = yield* kernel.listDecisions({
        companyId: "company-acme",
        status: "quarantined",
        viewerRole: "owner",
      });
      expect(ownerQuarantinedList).toHaveLength(1);
      expect(ownerQuarantinedList[0]?.privateContent).toBe(secretReply);

      // Re-enable policy, enqueue a new held reply, approve it, and verify agent can now see privateContent.
      yield* kernel.setPolicy({
        scope: "company",
        companyId: "company-acme",
        targetKind: "agent-reply",
        targetId: "negotiator-bot",
        mode: "owner-review",
      });
      const held2 = yield* kernel.enqueueDecision({
        kind: "agent-reply-review",
        companyId: "company-acme",
        actorAgent: "negotiator-bot",
        targetKind: "agent-reply",
        targetId: "negotiator-bot",
        targetLabel: "Negotiator Bot",
        summary: "Approved counteroffer reply",
        proposedAction: "Post reply to vendor chat",
        payloadPreview: "Counteroffer v2",
        privateContent: secretReply,
      });

      yield* kernel.resolveDecision({
        decisionId: held2.id,
        resolution: "approved",
        decidedBy: "owner",
        expectedPayloadHash: held2.payloadHash,
      });

      const agentApprovedGet = yield* kernel.getDecision({
        decisionId: held2.id,
        viewerRole: "agent",
      });
      expect(Option.isSome(agentApprovedGet)).toBe(true);
      if (Option.isSome(agentApprovedGet)) {
        expect(agentApprovedGet.value.status).toBe("approved");
        expect(agentApprovedGet.value.privateContent).toBe(secretReply);
      }
    }).pipe(Effect.provide(makeMemoryLayer())),
);

it.effect(
  "deduplicates task redeliveries via idempotencyKey and rejects conflicting payloads",
  () =>
    Effect.gen(function* () {
      const kernel = yield* PolicyKernelService.PolicyKernelService;
      const baseInput = {
        kind: "file-transfer" as const,
        companyId: "company-acme",
        actorAgent: "sync-agent",
        targetKind: "file-transfer" as const,
        targetId: "company-partner",
        targetLabel: "Partner Co Shared Vault",
        summary: "Transfer quarterly report PDF",
        proposedAction: "Copy q4-report.pdf to company-partner",
        payloadPreview: "q4-report.pdf (2.4 MB)",
        payload: { file: "q4-report.pdf", dest: "company-partner" },
        idempotencyKey: "transfer-q4-report-v1",
      };

      // Concurrent redeliveries produce a single durable DecisionItem.
      const results = yield* Effect.all(
        Array.from({ length: 6 }, () => kernel.enqueueDecision(baseInput)),
        { concurrency: "unbounded" },
      );
      const uniqueIds = new Set(results.map((item) => item.id));
      expect(uniqueIds.size).toBe(1);

      const listed = yield* kernel.listDecisions({
        companyId: "company-acme",
        kind: "file-transfer",
        viewerRole: "owner",
      });
      expect(listed).toHaveLength(1);

      // Reusing the same idempotencyKey with a mutated payload MUST fail.
      const conflictExit = yield* Effect.exit(
        kernel.enqueueDecision({
          ...baseInput,
          payload: { file: "secrets.env", dest: "company-partner" },
        }),
      );
      expect(Exit.isFailure(conflictExit)).toBe(true);
      if (Exit.isFailure(conflictExit)) {
        expect(conflictExit.cause.reasons[0]).toMatchObject({
          _tag: "Fail",
          error: { _tag: "DecisionPayloadHashMismatchError" },
        });
      }
    }).pipe(Effect.provide(makeMemoryLayer())),
);

it.effect("evaluates all policy modes deterministically including allowFileSharing guard", () =>
  Effect.gen(function* () {
    const kernel = yield* PolicyKernelService.PolicyKernelService;

    // Default (no rule) -> write requires decision, read allowed.
    const defaultWrite = yield* kernel.evaluateAction({
      scope: "personal",
      targetKind: "website",
      targetId: "example.com",
      operation: "write",
      involvesFileSharing: false,
    });
    expect(defaultWrite.decision).toBe("require-decision");
    expect(defaultWrite.matchedRuleId).toBeNull();

    // read-only -> read allowed, write denied.
    yield* kernel.setPolicy({
      scope: "personal",
      targetKind: "website",
      targetId: "example.com",
      mode: "read-only",
    });
    expect(
      (yield* kernel.evaluateAction({
        scope: "personal",
        targetKind: "website",
        targetId: "example.com",
        operation: "read",
        involvesFileSharing: false,
      })).decision,
    ).toBe("allow");
    expect(
      (yield* kernel.evaluateAction({
        scope: "personal",
        targetKind: "website",
        targetId: "example.com",
        operation: "write",
        involvesFileSharing: false,
      })).decision,
    ).toBe("deny");

    // full-access with allowFileSharing=false -> normal write allowed, file sharing requires decision.
    yield* kernel.setPolicy({
      scope: "company",
      companyId: "company-acme",
      targetKind: "file-transfer",
      targetId: "partner-a",
      mode: "full-access",
      allowFileSharing: false,
    });
    expect(
      (yield* kernel.evaluateAction({
        scope: "company",
        companyId: "company-acme",
        targetKind: "file-transfer",
        targetId: "partner-a",
        operation: "write",
        involvesFileSharing: true,
      })).decision,
    ).toBe("require-decision");

    // Enable allowFileSharing -> allowed.
    yield* kernel.setPolicy({
      scope: "company",
      companyId: "company-acme",
      targetKind: "file-transfer",
      targetId: "partner-a",
      mode: "full-access",
      allowFileSharing: true,
    });
    expect(
      (yield* kernel.evaluateAction({
        scope: "company",
        companyId: "company-acme",
        targetKind: "file-transfer",
        targetId: "partner-a",
        operation: "write",
        involvesFileSharing: true,
      })).decision,
    ).toBe("allow");

    // Unknown decisionId fails with DecisionNotFoundError.
    const missingClaim = yield* Effect.exit(
      kernel.claimApprovedExecution({
        decisionId: DecisionItemId.make("dec-missing"),
        expectedPayloadHash: "0".repeat(64),
      }),
    );
    expect(Exit.isFailure(missingClaim)).toBe(true);
    if (Exit.isFailure(missingClaim)) {
      expect(missingClaim.cause.reasons[0]).toMatchObject({
        _tag: "Fail",
        error: { _tag: "DecisionNotFoundError" },
      });
    }
  }).pipe(Effect.provide(makeMemoryLayer())),
);
