import { describe, expect, it } from "vite-plus/test";
import type { RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

import {
  automaticFailureRetryDelayMsForCount,
  continuationChainRunIds,
  isOutageOrRateLimitFailure,
  isSwarmLeadMessage,
  latestContinuationRun,
  rootContinuationRun,
  supportsAutomaticFailureRetry,
  supportsAutomaticLeadFailureRetry,
  unsentContinuationSource,
  unsentManualContinuationSource,
} from "./orchestrationV2ManualContinuation.ts";

// The source only reads id/manualContinuationOfRunId on runs, runId+attemptOrdinal+reason+id
// on attempts, and runAttemptId on turns, so the fixtures carry just those fields.
const run = (id: string, manualContinuationOfRunId?: string) =>
  ({ id, manualContinuationOfRunId }) as unknown as OrchestrationV2Run;

const attempt = (id: string, runId: string, ordinal: number, reason = "initial") =>
  ({ id, runId, attemptOrdinal: ordinal, reason }) as unknown as OrchestrationV2RunAttempt;

const turn = (runAttemptId: string | null) =>
  ({ runAttemptId: runAttemptId as RunAttemptId | null }) as OrchestrationV2ProviderTurn;

const projection = (
  runs: OrchestrationV2Run[],
  attempts: OrchestrationV2RunAttempt[],
  providerTurns: OrchestrationV2ProviderTurn[],
) =>
  ({ runs, attempts, providerTurns }) as Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "providerTurns"
  >;

describe("unsentManualContinuationSource", () => {
  it("returns the source run when it never had an accepted attempt", () => {
    const source = run("src");
    expect(
      unsentManualContinuationSource(run("r2", "src" as RunId), projection([source], [], [])),
    ).toBe(source);
  });

  it("returns undefined once the source attempt was accepted", () => {
    const a1 = attempt("a1", "src", 1);
    expect(
      unsentManualContinuationSource(
        run("r2", "src" as RunId),
        projection([run("src")], [a1], [turn("a1")]),
      ),
    ).toBeUndefined();
  });

  it("returns the source when a steering restart ran after the accepted attempt", () => {
    const source = run("src");
    const a1 = attempt("a1", "src", 1);
    const a2 = attempt("a2", "src", 2, "steering_restart");
    expect(
      unsentManualContinuationSource(
        run("r2", "src" as RunId),
        projection([source], [a1, a2], [turn("a1")]),
      ),
    ).toBe(source);
  });

  it("ignores a steering restart that predates the accepted attempt", () => {
    const a1 = attempt("a1", "src", 1, "steering_restart");
    const a2 = attempt("a2", "src", 2);
    expect(
      unsentManualContinuationSource(
        run("r2", "src" as RunId),
        projection([run("src")], [a1, a2], [turn("a2")]),
      ),
    ).toBeUndefined();
  });

  it("walks a chain of manual continuations until a source that never delivered", () => {
    const root = run("root");
    const mid = run("mid", "root" as RunId);
    expect(
      unsentManualContinuationSource(run("r3", "mid" as RunId), projection([root, mid], [], [])),
    ).toBe(root);
  });

  it("treats a turn with promptDropped as unsent", () => {
    const source = run("src");
    const a1 = attempt("a1", "src", 1);
    const dropped = { ...turn("a1"), promptDropped: true as const };
    expect(
      unsentManualContinuationSource(
        run("r2", "src" as RunId),
        projection([source], [a1], [dropped]),
      ),
    ).toBe(source);
  });
});

describe("continuation chain and Swarm Lead retry helpers", () => {
  const chainRun = (
    id: string,
    ordinal: number,
    status: OrchestrationV2Run["status"],
    links: {
      restartContinuationOfRunId?: string;
      manualContinuationOfRunId?: string;
      usageLimitContinuationOfRunId?: string;
    } = {},
  ) =>
    ({
      id,
      ordinal,
      status,
      ...links,
    }) as unknown as OrchestrationV2Run;

  it("walks mixed restart, manual, and usage-limit continuations to root and latest", () => {
    const r1 = chainRun("r1", 1, "failed");
    const r2 = chainRun("r2", 2, "failed", { restartContinuationOfRunId: "r1" });
    const r3 = chainRun("r3", 3, "running", { manualContinuationOfRunId: "r2" });
    const rolledBack = chainRun("r-rolled", 4, "rolled_back", {
      restartContinuationOfRunId: "r2",
    });
    const unrelated = chainRun("other", 5, "completed");
    const runs = [r1, r2, r3, rolledBack, unrelated];

    expect(rootContinuationRun(r3, runs)).toBe(r1);
    expect([...continuationChainRunIds("r1" as RunId, runs)]).toEqual(["r1", "r2", "r3"]);
    expect(latestContinuationRun("r1" as RunId, runs)).toBe(r3);
    expect(unsentContinuationSource(r3, projection(runs, [], []))).toBe(r1);
  });

  it("classifies retryable Lead failures while excluding permanent and usage-limit failures", () => {
    expect(
      supportsAutomaticLeadFailureRetry({
        class: "provider_error",
        message: "The provider process exited with code 1073807364.",
        code: null,
        retryable: null,
      }),
    ).toBe(true);
    expect(
      supportsAutomaticLeadFailureRetry({
        class: "transport_error",
        message: "Connection reset",
        code: null,
        retryable: true,
      }),
    ).toBe(true);
    expect(
      supportsAutomaticLeadFailureRetry({
        class: "provider_error",
        message: "Request too large",
        code: "413",
        retryable: false,
      }),
    ).toBe(false);
    expect(
      supportsAutomaticLeadFailureRetry({
        class: "usage_limit",
        message: "Rate limited",
        code: null,
        retryable: true,
      }),
    ).toBe(false);
    expect(
      supportsAutomaticLeadFailureRetry({
        class: "permission_error",
        message: "Sign in required",
        code: null,
        retryable: null,
      }),
    ).toBe(false);
    expect(
      supportsAutomaticLeadFailureRetry({
        class: "validation_error",
        message: "Invalid input",
        code: null,
        retryable: null,
      }),
    ).toBe(false);
  });

  it("identifies Swarm and Compare Lead messages and excludes Solo, Forum, and plain turns", () => {
    const baseTeam = {
      kind: "code" as const,
      autoSize: true,
      pool: [],
      skills: [],
      sources: [],
      evaluation: "lead" as const,
      synthesis: true,
      helpers: [],
    };
    expect(
      isSwarmLeadMessage({
        text: "Ship it",
        context: { version: 1, records: [], team: { ...baseTeam, mode: "swarm" } },
      }),
    ).toBe(true);
    expect(
      isSwarmLeadMessage({
        text: "Compare",
        context: { version: 1, records: [], team: { ...baseTeam, mode: "compare" } },
      }),
    ).toBe(true);
    expect(
      isSwarmLeadMessage({
        text: "/swarm audit the parser",
      }),
    ).toBe(true);
    expect(
      isSwarmLeadMessage({
        text: "Solo task",
        context: { version: 1, records: [], team: { ...baseTeam, mode: "one" } },
      }),
    ).toBe(false);
    expect(isSwarmLeadMessage({ text: "Plain question" })).toBe(false);
  });

  it("uses outage backoff for DNS/timeout/429/5xx failures and excludes permanent messages even with null retryable", () => {
    const crash = {
      class: "provider_error" as const,
      message: "The provider process exited with code 1073807364.",
      code: null,
      retryable: null,
    };
    const outage = {
      class: "transport_error" as const,
      message: "Connection failed: error sending request (ETIMEDOUT)",
      code: "ETIMEDOUT",
      retryable: true,
    };
    const silenceTimeout = {
      class: "provider_error" as const,
      message:
        "Antigravity sent nothing for 15 minutes, so T3 Code stopped the turn and restarted the agent.",
      code: null,
      retryable: null,
    };
    expect(isOutageOrRateLimitFailure(crash)).toBe(false);
    expect([0, 1, 2, 3].map((i) => automaticFailureRetryDelayMsForCount(crash, i))).toEqual([
      0,
      3_000,
      10_000,
      undefined,
    ]);
    expect(isOutageOrRateLimitFailure(outage)).toBe(true);
    expect([0, 1, 2, 3].map((i) => automaticFailureRetryDelayMsForCount(outage, i))).toEqual([
      3_000,
      15_000,
      45_000,
      undefined,
    ]);
    expect(isOutageOrRateLimitFailure(silenceTimeout)).toBe(true);
    expect(
      isOutageOrRateLimitFailure({
        class: "transport_error",
        message: "There was a network issue connecting to Antigravity. Retry this turn.",
        code: "NETWORK_ERROR",
        retryable: true,
      }),
    ).toBe(true);
    expect(
      isOutageOrRateLimitFailure({
        class: "transport_error",
        message: "Antigravity timed out waiting for a response from the server. Retry this turn.",
        code: "STREAM_IDLE_TIMEOUT",
        retryable: true,
      }),
    ).toBe(true);
    expect(
      supportsAutomaticFailureRetry({
        class: "provider_error",
        message: 'The agent did not accept the model "gemini-helium".',
        code: null,
        retryable: null,
      }),
    ).toBe(false);
    expect(
      supportsAutomaticFailureRetry({
        class: "provider_error",
        message: "Internal error: Provider request failed",
        code: "-32603",
        retryable: null,
      }),
    ).toBe(true);
  });
});
