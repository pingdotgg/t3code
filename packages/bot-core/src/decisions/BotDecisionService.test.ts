import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import type {
  BotAutonomyPolicy,
  BotDecisionProposeInput,
  BotId,
  ThreadId,
} from "@t3tools/contracts";

import {
  evaluateAutonomyDecision,
  layer as botDecisionLayer,
  BotDecisionService,
} from "./BotDecisionService.ts";
import { makeAuthorizeServiceCall } from "../server/BotPlatformShared.ts";

const botA = "bot-a" as BotId;
const botB = "bot-b" as BotId;
const threadA = "thread-a" as ThreadId;

const testLayer = () =>
  botDecisionLayer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

const makePolicy = (overrides: Partial<BotAutonomyPolicy> = {}): BotAutonomyPolicy =>
  ({
    botId: botA,
    level: "co-pilot",
    autoAllowedClasses: [],
    protectedDomains: ["billing", "auth", "credentials"],
    maxRunsPerDay: 12,
    requireVerificationBeforeShip: true,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }) as BotAutonomyPolicy;

const proposeInput = (
  overrides: Partial<BotDecisionProposeInput> = {},
): BotDecisionProposeInput => ({
  botId: botA,
  actionClass: "web.search",
  actionKind: "mcp_tool",
  title: "Search the web",
  summary: "Run a web search for release notes.",
  proposedActionJson: JSON.stringify({ query: "t3 code release notes" }),
  risk: "low",
  ...overrides,
});

describe("evaluateAutonomyDecision", () => {
  it("never auto-executes in co-build", () => {
    const result = evaluateAutonomyDecision({
      policy: makePolicy({ level: "co-build", autoAllowedClasses: ["web.search"] }),
      actionClass: "web.search",
      risk: "low",
    });
    assert.isFalse(result.autoExecute);
  });

  it("in co-pilot auto-executes only auto-allowed low-risk classes", () => {
    const allowed = evaluateAutonomyDecision({
      policy: makePolicy({ level: "co-pilot", autoAllowedClasses: ["web.search"] }),
      actionClass: "Web.Search",
      risk: "low",
    });
    assert.isTrue(allowed.autoExecute);

    const mediumRisk = evaluateAutonomyDecision({
      policy: makePolicy({ level: "co-pilot", autoAllowedClasses: ["web.search"] }),
      actionClass: "web.search",
      risk: "medium",
    });
    assert.isFalse(mediumRisk.autoExecute);

    const unlisted = evaluateAutonomyDecision({
      policy: makePolicy({ level: "co-pilot", autoAllowedClasses: ["web.search"] }),
      actionClass: "thread.launch",
      risk: "low",
    });
    assert.isFalse(unlisted.autoExecute);
  });

  it("in autopilot auto-executes low-risk or auto-allowed low/medium-risk classes", () => {
    const lowUnlisted = evaluateAutonomyDecision({
      policy: makePolicy({ level: "autopilot" }),
      actionClass: "thread.launch",
      risk: "low",
    });
    assert.isTrue(lowUnlisted.autoExecute);

    const mediumAllowed = evaluateAutonomyDecision({
      policy: makePolicy({ level: "autopilot", autoAllowedClasses: ["thread.launch"] }),
      actionClass: "thread.launch",
      risk: "medium",
    });
    assert.isTrue(mediumAllowed.autoExecute);

    const mediumUnlisted = evaluateAutonomyDecision({
      policy: makePolicy({ level: "autopilot" }),
      actionClass: "thread.launch",
      risk: "medium",
    });
    assert.isFalse(mediumUnlisted.autoExecute);
  });

  it("never auto-executes protected domains or high-risk actions at any level", () => {
    for (const level of ["co-build", "co-pilot", "autopilot"] as const) {
      const protectedHit = evaluateAutonomyDecision({
        policy: makePolicy({ level, autoAllowedClasses: ["billing.invoice"] }),
        actionClass: "billing.invoice",
        risk: "low",
      });
      assert.isFalse(protectedHit.autoExecute);

      const protectedSubstring = evaluateAutonomyDecision({
        policy: makePolicy({ level }),
        actionClass: "oauth.credentials.refresh",
        risk: "low",
      });
      assert.isFalse(protectedSubstring.autoExecute);

      const highRisk = evaluateAutonomyDecision({
        policy: makePolicy({ level, autoAllowedClasses: ["web.search"] }),
        actionClass: "web.search",
        risk: "high",
      });
      assert.isFalse(highRisk.autoExecute);
    }
  });

  it("matches wildcard-style protected domain tokens", () => {
    const result = evaluateAutonomyDecision({
      policy: makePolicy({ level: "autopilot", protectedDomains: ["deploy.*"] }),
      actionClass: "deploy.production",
      risk: "low",
    });
    assert.isFalse(result.autoExecute);
  });
});

describe("BotDecisionService", () => {
  it.effect("returns default co-build policy when no row exists and persists updates", () =>
    Effect.gen(function* () {
      const decisions = yield* BotDecisionService;

      const initial = yield* decisions.getAutonomyPolicy({ botId: botA });
      assert.strictEqual(initial.level, "co-build");
      assert.deepEqual(initial.autoAllowedClasses, []);
      assert.deepEqual(initial.protectedDomains, ["billing", "auth", "credentials"]);
      assert.strictEqual(initial.maxRunsPerDay, 12);
      assert.isTrue(initial.requireVerificationBeforeShip);

      const updated = yield* decisions.setAutonomyPolicy({
        botId: botA,
        level: "co-pilot",
        autoAllowedClasses: [" Web.Search ", "web.search", "thread.launch"],
        maxRunsPerDay: 5,
      });
      assert.strictEqual(updated.level, "co-pilot");
      assert.deepEqual(updated.autoAllowedClasses, ["web.search", "thread.launch"]);
      assert.deepEqual(updated.protectedDomains, ["billing", "auth", "credentials"]);
      assert.strictEqual(updated.maxRunsPerDay, 5);

      const reread = yield* decisions.getAutonomyPolicy({ botId: botA });
      assert.strictEqual(reread.level, "co-pilot");
      assert.deepEqual(reread.autoAllowedClasses, ["web.search", "thread.launch"]);
      assert.strictEqual(reread.maxRunsPerDay, 5);

      const otherBot = yield* decisions.getAutonomyPolicy({ botId: botB });
      assert.strictEqual(otherBot.level, "co-build");

      const invalid = yield* Effect.flip(
        decisions.setAutonomyPolicy({ botId: botA, autoAllowedClasses: ["  "] }),
      );
      assert.strictEqual(invalid._tag, "BotDecisionValidationError");

      const invalidRuns = yield* Effect.flip(
        decisions.setAutonomyPolicy({ botId: botA, maxRunsPerDay: 0 }),
      );
      assert.strictEqual(invalidRuns._tag, "BotDecisionValidationError");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("validates proposedActionJson and rejects secret keys at any depth", () =>
    Effect.gen(function* () {
      const decisions = yield* BotDecisionService;

      const badJson = yield* Effect.flip(
        decisions.proposeDecision(proposeInput({ proposedActionJson: "{not json" })),
      );
      assert.strictEqual(badJson._tag, "BotDecisionValidationError");

      const topLevelSecret = yield* Effect.flip(
        decisions.proposeDecision(
          proposeInput({ proposedActionJson: JSON.stringify({ accessToken: "x" }) }),
        ),
      );
      assert.strictEqual(topLevelSecret._tag, "BotDecisionValidationError");

      const nestedSecret = yield* Effect.flip(
        decisions.proposeDecision(
          proposeInput({
            proposedActionJson: JSON.stringify({
              service: "linear",
              auth: { refresh_token: "x" },
              extra: [{ passwordHash: "y" }],
            }),
          }),
        ),
      );
      assert.strictEqual(nestedSecret._tag, "BotDecisionValidationError");

      const pkce = yield* Effect.flip(
        decisions.proposeDecision(
          proposeInput({ proposedActionJson: JSON.stringify({ pkceVerifier: "x" }) }),
        ),
      );
      assert.strictEqual(pkce._tag, "BotDecisionValidationError");

      const emptyClass = yield* Effect.flip(
        decisions.proposeDecision(proposeInput({ actionClass: "   " })),
      );
      assert.strictEqual(emptyClass._tag, "BotDecisionValidationError");

      const clean = yield* decisions.proposeDecision(proposeInput());
      assert.strictEqual(clean.state, "pending");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("proposes, lists, and resolves decisions through their lifecycle", () =>
    Effect.gen(function* () {
      const decisions = yield* BotDecisionService;

      const first = yield* decisions.proposeDecision(proposeInput({ threadId: threadA }));
      yield* TestClock.adjust("1 second");
      const second = yield* decisions.proposeDecision(
        proposeInput({ botId: botB, title: "Launch a thread" }),
      );
      yield* TestClock.adjust("1 second");
      const third = yield* decisions.proposeDecision(
        proposeInput({ title: "Merge a PR", actionKind: "merge_pr", risk: "medium" }),
      );

      const all = yield* decisions.listDecisions({});
      assert.deepEqual(
        all.decisions.map((decision) => decision.id),
        [third.id, second.id, first.id],
      );

      const botOnly = yield* decisions.listDecisions({ botId: botA });
      assert.deepEqual(
        botOnly.decisions.map((decision) => decision.id),
        [third.id, first.id],
      );

      const fetched = yield* decisions.getDecision({ decisionId: first.id });
      assert.strictEqual(fetched.threadId, threadA);
      assert.strictEqual(fetched.state, "pending");
      assert.deepEqual(fetched.evidence, []);
      assert.strictEqual(fetched.resolutionNote, null);
      assert.strictEqual(fetched.resolvedAt, null);

      const missing = yield* Effect.flip(decisions.getDecision({ decisionId: "missing" as never }));
      assert.strictEqual(missing._tag, "BotDecisionNotFoundError");

      const resolved = yield* decisions.resolveDecision({
        decisionId: first.id,
        resolution: "approve",
        note: "looks good",
      });
      assert.strictEqual(resolved.decision.state, "approved");
      assert.strictEqual(resolved.decision.resolutionNote, "looks good");
      assert.isNotNull(resolved.decision.resolvedAt);
      assert.strictEqual(resolved.promotedActionClass, null);

      const tweaked = yield* decisions.resolveDecision({
        decisionId: third.id,
        resolution: "tweak",
      });
      assert.strictEqual(tweaked.decision.state, "tweaked");

      const approvedOnly = yield* decisions.listDecisions({ state: "approved" });
      assert.deepEqual(
        approvedOnly.decisions.map((decision) => decision.id),
        [first.id],
      );
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("rejects resolving a decision that is no longer pending", () =>
    Effect.gen(function* () {
      const decisions = yield* BotDecisionService;
      const decision = yield* decisions.proposeDecision(proposeInput());
      yield* decisions.resolveDecision({ decisionId: decision.id, resolution: "reject" });

      const again = yield* Effect.flip(
        decisions.resolveDecision({ decisionId: decision.id, resolution: "approve" }),
      );
      assert.strictEqual(again._tag, "BotDecisionStateError");

      const expiredPast = yield* decisions.proposeDecision(
        proposeInput({ expiresAt: "2000-01-01T00:00:00.000Z" }),
      );
      yield* TestClock.adjust("12000 days");
      const expiredFailure = yield* Effect.flip(
        decisions.resolveDecision({ decisionId: expiredPast.id, resolution: "approve" }),
      );
      assert.strictEqual(expiredFailure._tag, "BotDecisionStateError");
      const reread = yield* decisions.getDecision({ decisionId: expiredPast.id });
      assert.strictEqual(reread.state, "expired");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("approve_auto promotes the class unless protected or high-risk", () =>
    Effect.gen(function* () {
      const decisions = yield* BotDecisionService;

      const promotable = yield* decisions.proposeDecision(proposeInput());
      const promoted = yield* decisions.resolveDecision({
        decisionId: promotable.id,
        resolution: "approve_auto",
      });
      assert.strictEqual(promoted.decision.state, "approved_auto");
      assert.strictEqual(promoted.promotedActionClass, "web.search");
      const policy = yield* decisions.getAutonomyPolicy({ botId: botA });
      assert.deepEqual(policy.autoAllowedClasses, ["web.search"]);
      assert.strictEqual(policy.level, "co-build");

      const protectedDecision = yield* decisions.proposeDecision(
        proposeInput({ actionClass: "billing.invoice", actionKind: "custom" }),
      );
      const blocked = yield* decisions.resolveDecision({
        decisionId: protectedDecision.id,
        resolution: "approve_auto",
      });
      assert.strictEqual(blocked.decision.state, "approved_auto");
      assert.strictEqual(blocked.promotedActionClass, null);

      const highRisk = yield* decisions.proposeDecision(proposeInput({ risk: "high" }));
      const highRiskBlocked = yield* decisions.resolveDecision({
        decisionId: highRisk.id,
        resolution: "approve_auto",
      });
      assert.strictEqual(highRiskBlocked.promotedActionClass, null);

      const after = yield* decisions.getAutonomyPolicy({ botId: botA });
      assert.deepEqual(after.autoAllowedClasses, ["web.search"]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("expires stale pending decisions without touching resolved or unexpired rows", () =>
    Effect.gen(function* () {
      const decisions = yield* BotDecisionService;
      const past = yield* decisions.proposeDecision(
        proposeInput({ expiresAt: "2026-01-01T00:00:00.000Z" }),
      );
      const future = yield* decisions.proposeDecision(
        proposeInput({ expiresAt: "2999-01-01T00:00:00.000Z" }),
      );
      const noExpiry = yield* decisions.proposeDecision(proposeInput());
      const alreadyResolved = yield* decisions.proposeDecision(
        proposeInput({ expiresAt: "2026-01-01T00:00:00.000Z" }),
      );
      yield* decisions.resolveDecision({
        decisionId: alreadyResolved.id,
        resolution: "approve",
      });

      const expiredCount = yield* decisions.expireStaleDecisions("2026-06-01T00:00:00.000Z");
      assert.strictEqual(expiredCount, 1);
      assert.strictEqual((yield* decisions.getDecision({ decisionId: past.id })).state, "expired");
      assert.strictEqual(
        (yield* decisions.getDecision({ decisionId: future.id })).state,
        "pending",
      );
      assert.strictEqual(
        (yield* decisions.getDecision({ decisionId: noExpiry.id })).state,
        "pending",
      );
      assert.strictEqual(
        (yield* decisions.getDecision({ decisionId: alreadyResolved.id })).state,
        "approved",
      );

      const secondRun = yield* decisions.expireStaleDecisions("2026-06-01T00:00:00.000Z");
      assert.strictEqual(secondRun, 0);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "preserves the immutable protected-domain floor and refuses custom or wildcard auto-promotion",
    () =>
      Effect.gen(function* () {
        const decisions = yield* BotDecisionService;
        const wiped = yield* decisions.setAutonomyPolicy({
          botId: botA,
          level: "autopilot",
          protectedDomains: [],
        });
        assert.deepEqual(wiped.protectedDomains, ["billing", "auth", "credentials"]);

        const custom = yield* decisions.proposeDecision(
          proposeInput({ actionKind: "custom", actionClass: "ops.cleanup", risk: "low" }),
        );
        const customResolved = yield* decisions.resolveDecision({
          decisionId: custom.id,
          resolution: "approve_auto",
        });
        assert.strictEqual(customResolved.promotedActionClass, null);

        const wildcard = yield* decisions.proposeDecision(
          proposeInput({ actionKind: "mcp_tool", actionClass: "*", risk: "low" }),
        );
        const wildcardResolved = yield* decisions.resolveDecision({
          decisionId: wildcard.id,
          resolution: "approve_auto",
        });
        assert.strictEqual(wildcardResolved.promotedActionClass, null);

        const policyAfter = yield* decisions.getAutonomyPolicy({ botId: botA });
        assert.deepEqual(policyAfter.autoAllowedClasses, []);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "auto-opens a single pending execution gate for spending tools and consumes one-time approval grants atomically",
    () =>
      Effect.gen(function* () {
        const decisions = yield* BotDecisionService;
        const authorize = makeAuthorizeServiceCall(decisions);

        const readOnlyBilling = yield* authorize({
          botId: botA,
          serviceKey: "stripe",
          toolName: "list_invoices",
        });
        assert.deepEqual(readOnlyBilling, { allowed: true });

        const readSecret = yield* authorize({
          botId: botA,
          serviceKey: "vault",
          toolName: "get_secret",
        });
        assert.strictEqual(readSecret.allowed, false);

        const spendFirst = yield* authorize({
          botId: botA,
          serviceKey: "stripe",
          toolName: "charge_card",
          arguments: { amountUsd: 50 },
        });
        if (spendFirst.allowed) assert.fail("expected spendFirst to require approval");
        assert.isString(spendFirst.decisionId);

        const spendSecond = yield* authorize({
          botId: botA,
          serviceKey: "stripe",
          toolName: "charge_card",
          arguments: { amountUsd: 50 },
        });
        if (spendSecond.allowed) assert.fail("expected spendSecond to reuse pending gate");
        assert.strictEqual(spendSecond.decisionId, spendFirst.decisionId);

        const pending = yield* decisions.findPendingByActionClass({
          botId: botA,
          actionClass: "mcp:stripe:charge_card",
        });
        assert.isTrue(Option.isSome(pending));

        yield* decisions.resolveDecision({
          decisionId: spendFirst.decisionId as never,
          resolution: "approve",
        });

        const allowedOnce = yield* authorize({
          botId: botA,
          serviceKey: "stripe",
          toolName: "charge_card",
          arguments: { amountUsd: 50 },
        });
        assert.deepEqual(allowedOnce, { allowed: true });

        const blockedAgain = yield* authorize({
          botId: botA,
          serviceKey: "stripe",
          toolName: "charge_card",
          arguments: { amountUsd: 50 },
        });
        if (blockedAgain.allowed) assert.fail("expected blockedAgain to open a fresh gate");
        assert.notStrictEqual(blockedAgain.decisionId, spendFirst.decisionId);

        const alreadyMarked = yield* decisions.markExecuted({
          decisionId: spendFirst.decisionId as never,
        });
        assert.strictEqual(alreadyMarked, false);
      }).pipe(Effect.provide(testLayer())),
  );
});
