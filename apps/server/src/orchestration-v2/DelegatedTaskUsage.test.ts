import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  type ServerProvider,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  accountUsageLimits,
  delegatedTokens,
  subscriptionUsage,
  terminalUsageLimits,
  threadTokens,
  usageSummary,
} from "./DelegatedTaskUsage.ts";

const instanceId = ProviderInstanceId.make("codex");
const providerThreadId = ProviderThreadId.make("thread:root");
const first = {
  id: RunAttemptId.make("attempt:first"),
  providerThreadId,
  providerTurnId: ProviderTurnId.make("turn:first"),
};
const retry = {
  id: RunAttemptId.make("attempt:retry"),
  providerThreadId,
  providerTurnId: ProviderTurnId.make("turn:retry"),
};
const complete = {
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: true,
  inputTokens: 10,
  cachedInputTokens: 4,
  cacheCreationTokens: 2,
  outputTokens: 5,
  reasoningTokens: 3,
  models: ["one"],
} satisfies TurnTokenUsage;
const turn = (attempt: typeof first, turnTokenUsage?: TurnTokenUsage) => ({
  id: attempt.providerTurnId,
  providerThreadId,
  runAttemptId: attempt.id,
  status: "completed" as const,
  tokenUsage: { usedTokens: 9999 },
  turnTokenUsage,
});

const window = {
  id: "primary",
  label: "Session",
  kind: "session",
  usedPercent: 12.5,
  resetsAt: "2026-09-10T12:00:00Z",
  modelIds: ["one"],
} as const;
const start = { checkedAt: "2026-09-10T09:00:00Z", windows: [window] };
const end = { checkedAt: "2026-09-10T09:05:00Z", windows: [{ ...window, usedPercent: 13.25 }] };
const before = accountUsageLimits(start);
const after = accountUsageLimits(end);

describe("delegated usage", () => {
  it("counts failed attempts, retries and continuations once, excluding native and unrelated turns", () => {
    const tokens = delegatedTokens(
      [first, retry],
      [
        { ...turn(first, complete), status: "failed" },
        turn(retry, { ...complete, inputTokens: 999 }),
        turn(retry, { ...complete, otherUsage: { inputTokens: 16, outputTokens: 4 } }),
        {
          ...turn(retry, { ...complete, models: ["two"] }),
          id: ProviderTurnId.make("turn:continue"),
        },
        {
          ...turn(retry, complete),
          id: ProviderTurnId.make("turn:child"),
          providerThreadId: ProviderThreadId.make("thread:native"),
        },
        turn(
          {
            ...first,
            id: RunAttemptId.make("attempt:other"),
            providerTurnId: ProviderTurnId.make("turn:other"),
          },
          complete,
        ),
      ],
    );
    assert.deepEqual(tokens, {
      status: "complete",
      inputTokens: 30,
      outputTokens: 15,
      totalTokens: 45,
      cachedInputTokens: 12,
      cacheCreationTokens: 6,
      reasoningTokens: 9,
      otherUsage: { inputTokens: 16, outputTokens: 4 },
      models: ["one", "two"],
    });
  });

  it("counts a steered turn once across attempts and ignores an in-flight turn", () => {
    const steer = { ...retry, providerTurnId: first.providerTurnId };
    const tokens = delegatedTokens(
      [first, steer],
      [
        turn(first, complete),
        { ...turn(retry, complete), status: "running" },
        {
          ...turn(first, complete),
          id: ProviderTurnId.make("native"),
          providerThreadId: ProviderThreadId.make("child"),
        },
      ],
    );
    assert.deepEqual(tokens, delegatedTokens([first], [turn(first, complete)]));
  });

  it("includes finished turns of a still-running multi-turn attempt without downgrading the total", () => {
    const active = { ...first, status: "running" as const, providerTurnId: retry.providerTurnId };
    const tokens = threadTokens(
      [active],
      [
        turn(first, complete),
        { ...turn(retry, complete), runAttemptId: first.id, status: "running" },
      ],
    );
    assert.deepEqual(tokens, delegatedTokens([first], [turn(first, complete)]));
  });

  it("distinguishes partial counts from context-window usage and a measured zero", () => {
    assert.equal(delegatedTokens([first], [turn(first)]).status, "unavailable");
    assert.equal(delegatedTokens([], []).status, "unavailable");
    assert.equal(
      delegatedTokens([first, retry], [turn(first), turn(retry, complete)]).status,
      "partial",
    );
    const partial = delegatedTokens(
      [first],
      [
        turn(first, {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          inputTokens: 6,
        }),
      ],
    );
    assert.equal(partial.status, "partial");
    assert.equal(partial.totalTokens, 6);
    assert.equal(
      delegatedTokens(
        [first],
        [
          turn(first, {
            ...complete,
            inputTokens: 0,
            outputTokens: 0,
          }),
        ],
      ).status,
      "complete",
    );
  });

  it("reports account movement only across two observations of the same window", () => {
    const subscription = subscriptionUsage(instanceId, before, after);
    assert.deepEqual(subscription.windows[0], {
      id: "primary",
      label: "Session",
      kind: "session",
      modelIds: ["one"],
      resetAt: window.resetsAt,
      status: "available",
      beforeCheckedAt: start.checkedAt,
      afterCheckedAt: end.checkedAt,
      beforeUsedPercent: 12.5,
      afterUsedPercent: 13.25,
      observedDeltaPercentagePoints: 0.75,
    });
    const tokens = delegatedTokens([first], [turn(first, complete)]);
    assert.equal(
      usageSummary({ tokens, subscription }),
      "Tokens 15 (10 in, 5 out). Account usage: Session 13.25% (+0.75 pp)",
    );
    const reset = accountUsageLimits({
      ...end,
      windows: [{ ...window, usedPercent: 1, resetsAt: "2026-09-10T17:00:00Z" }],
    });
    const unavailable = accountUsageLimits({ ...end, unavailable: { reason: "probeFailed" } });
    for (const observation of [reset, unavailable, undefined, before]) {
      assert.isNull(
        subscriptionUsage(instanceId, before, observation).windows[0]
          ?.observedDeltaPercentagePoints,
      );
    }
    assert.isNull(
      subscriptionUsage(instanceId, undefined, after).windows[0]?.observedDeltaPercentagePoints,
    );
    const missingResetBefore = accountUsageLimits({
      ...start,
      windows: [{ ...window, usedPercent: 95, resetsAt: undefined }],
    });
    const missingResetAfter = accountUsageLimits({
      ...end,
      windows: [{ ...window, usedPercent: 5, resetsAt: undefined }],
    });
    const missingReset = subscriptionUsage(instanceId, missingResetBefore, missingResetAfter)
      .windows[0];
    assert.equal(missingReset?.status, "unavailable");
    assert.isNull(missingReset?.observedDeltaPercentagePoints);
  });

  it.effect("keeps the cache when a probe fails or never answers", () =>
    Effect.gen(function* () {
      const provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: start.checkedAt,
        models: [],
        skills: [],
        slashCommands: [],
        usageLimits: start,
      };
      const getProviders = Effect.succeed([provider]);
      const startedAt = DateTime.makeUnsafe(start.checkedAt);
      assert.deepEqual(
        yield* terminalUsageLimits(
          {
            getProviders,
            refreshUsageLimits: () => Effect.die("probe failed"),
          },
          instanceId,
          startedAt,
        ),
        before,
      );
      const probing = yield* Deferred.make<void>();
      const fiber = yield* terminalUsageLimits(
        {
          getProviders,
          refreshUsageLimits: () =>
            Deferred.succeed(probing, undefined).pipe(Effect.andThen(Effect.never)),
        },
        instanceId,
        startedAt,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(probing);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Fiber.join(fiber), before);
    }),
  );
});
