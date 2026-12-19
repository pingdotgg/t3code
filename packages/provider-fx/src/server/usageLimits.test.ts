import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { FxSettings } from "../settings.ts";
import { fxUsageOutputToLimits, readFxUsageLimits } from "./usageLimits.ts";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(FxSettings)({ enabled: true });
const checkedAt = "2026-10-15T12:30:00.000Z";

function processHandle(
  stdout: string,
  code: number,
  answered: Effect.Effect<void> = Effect.void,
  stderr = "",
) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_201),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.as(answered, { _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(
      Effect.as(
        answered,
        stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stdout)),
      ),
    ),
    stderr: Stream.unwrap(
      Effect.as(
        answered,
        stderr.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stderr)),
      ),
    ),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function usageJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    kind: "usage",
    schema_version: 2,
    source: "ai_gateway",
    period: "today",
    status: "ready",
    reason: null,
    fetched_at_ms: 1792067400000,
    budget: null,
    totals: {
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      request_count: 0,
      spend: 0,
    },
    models: [],
    codex: null,
    grok: null,
    google: null,
    token_pass: null,
    ...overrides,
  });
}

describe("fxUsageOutputToLimits", () => {
  it("maps an active Token Pass 5-hour window and monthly allowance", () => {
    const limits = fxUsageOutputToLimits(
      {
        code: 0,
        stderr: "",
        stdout: usageJson({
          token_pass: {
            granted: "5",
            remaining: "3.75",
            resets_at: "2026-11-01T00:00:00.000Z",
            window: {
              limit: "1",
              used: "0.25",
              used_percent: 25,
              started_at: "2026-10-15T10:00:00.000Z",
              resets_at: "2026-10-15T15:00:00.000Z",
            },
          },
        }),
      },
      checkedAt,
      { credentialFingerprint: "team:acme" },
    );

    assert.deepEqual(limits, {
      checkedAt,
      credentialFingerprint: "team:acme",
      windows: [
        {
          id: "token_pass_session",
          kind: "session",
          label: "Token Pass session",
          usedPercent: 25,
          resetsAt: "2026-10-15T15:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "token_pass_monthly",
          kind: "monthly",
          label: "Token Pass monthly",
          usedPercent: 25,
          resetsAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    });
  });

  it("handles an unstarted 5-hour window, Plus plans without a window, and exhausted monthly credits", () => {
    const unstarted = fxUsageOutputToLimits(
      {
        code: 0,
        stderr: "",
        stdout: usageJson({
          token_pass: {
            granted: "5",
            remaining: "5",
            resets_at: "2026-11-01T00:00:00.000Z",
            window: {
              limit: "1",
              used: "0",
              used_percent: 0,
              started_at: null,
              resets_at: null,
            },
          },
        }),
      },
      checkedAt,
    );
    assert.deepEqual(unstarted.windows, [
      {
        id: "token_pass_session",
        kind: "session",
        label: "Token Pass session",
        usedPercent: 0,
        windowDurationMins: 300,
      },
      {
        id: "token_pass_monthly",
        kind: "monthly",
        label: "Token Pass monthly",
        usedPercent: 0,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);

    const plus = fxUsageOutputToLimits(
      {
        code: 0,
        stderr: "",
        stdout: usageJson({
          token_pass: {
            granted: "20",
            remaining: "15",
            resets_at: "2026-11-01T00:00:00.000Z",
            window: null,
          },
        }),
      },
      checkedAt,
    );
    assert.deepEqual(plus.windows, [
      {
        id: "token_pass_monthly",
        kind: "monthly",
        label: "Token Pass monthly",
        usedPercent: 25,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);

    const exhausted = fxUsageOutputToLimits(
      {
        code: 0,
        stderr: "",
        stdout: usageJson({
          token_pass: {
            granted: "5",
            remaining: "0",
            resets_at: "2026-11-01T00:00:00.000Z",
            window: {
              limit: "1",
              used: "0",
              used_percent: 0,
              started_at: null,
              resets_at: null,
            },
          },
        }),
      },
      checkedAt,
    );
    assert.deepEqual(exhausted.windows, [
      {
        id: "token_pass_monthly",
        kind: "monthly",
        label: "Token Pass monthly",
        usedPercent: 100,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("keeps Token Pass windows when Hobby team usage reports fail", () => {
    const limits = fxUsageOutputToLimits(
      {
        code: 1,
        stderr: "",
        stdout: usageJson({
          status: "failed",
          reason: "not_available",
          token_pass: {
            granted: "5",
            remaining: "4",
            resets_at: "2026-11-01T00:00:00.000Z",
            window: {
              limit: "1",
              used: "0.5",
              used_percent: 50,
              started_at: "2026-10-15T10:00:00.000Z",
              resets_at: "2026-10-15T15:00:00.000Z",
            },
          },
        }),
      },
      checkedAt,
    );

    assert.isUndefined(limits.unavailable);
    assert.deepEqual(
      limits.windows.map((window) => [window.id, window.usedPercent]),
      [
        ["token_pass_session", 50],
        ["token_pass_monthly", 20],
      ],
    );
  });

  it.each([
    ["no Token Pass on team", { code: 0, stderr: "", stdout: usageJson({ token_pass: null }) }],
    [
      "Hobby team without Token Pass",
      {
        code: 1,
        stderr: "",
        stdout: usageJson({ status: "failed", reason: "not_available", token_pass: null }),
      },
    ],
    [
      "signed out of AI Gateway",
      {
        code: 1,
        stderr: "",
        stdout: usageJson({
          status: "unavailable",
          reason: "no_gateway_sign_in",
          token_pass: null,
        }),
      },
    ],
    [
      "older fx without token_pass field",
      {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({ kind: "usage", status: "ready" }),
      },
    ],
    [
      "older fx without usage subcommand",
      { code: 2, stderr: "fx: unknown command 'usage'\n", stdout: "" },
    ],
  ] as const)("marks %s as unsupported without a warning message", (_name, result) => {
    const limits = fxUsageOutputToLimits(result, checkedAt);
    assert.deepEqual(limits, {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported" },
    });
  });

  it.each([
    [
      "expired sign-in needing refresh",
      {
        code: 1,
        stderr: "",
        stdout: usageJson({ status: "unavailable", reason: "refresh_needed", token_pass: null }),
      },
      "refresh",
    ],
    [
      "network failure",
      {
        code: 1,
        stderr: "",
        stdout: usageJson({ status: "failed", reason: "network", token_pass: null }),
      },
      "Could not read fx Token Pass limits.",
    ],
    [
      "unparseable output",
      { code: 1, stderr: "connection reset", stdout: "" },
      "Could not read fx Token Pass limits.",
    ],
  ] as const)("marks %s as probeFailed", (_name, result, expectedMessage) => {
    const limits = fxUsageOutputToLimits(result, checkedAt);
    assert.equal(limits.unavailable?.reason, "probeFailed");
    assert.include(limits.unavailable?.message ?? "", expectedMessage);
  });
});

describe("readFxUsageLimits", () => {
  const runRead = (
    outputs: Record<string, { readonly code: number; readonly stdout?: string }>,
    options?: {
      readonly gatewayStatus?: {
        readonly signedIn: boolean | undefined;
        readonly team: string | undefined;
      };
      readonly usageDelay?: Duration.Input;
      readonly usageSpawned?: Deferred.Deferred<void>;
    },
  ) =>
    Effect.gen(function* () {
      const invoked: Array<{ readonly args: string; readonly provider: string | undefined }> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const standard = ChildProcess.isStandardCommand(command) ? command : undefined;
        const args = standard?.args.join(" ") ?? "";
        const providerValue = standard?.options.env?.FX_PROVIDER;
        const provider =
          typeof providerValue === "string" || providerValue === undefined
            ? providerValue
            : Redacted.value(providerValue);
        invoked.push({ args, provider });
        const output = outputs[args] ?? { code: 2, stdout: "" };
        return Effect.gen(function* () {
          if (args.startsWith("usage ") && options?.usageSpawned) {
            yield* Deferred.succeed(options.usageSpawned, undefined);
          }
          return processHandle(
            output.stdout ?? "",
            output.code,
            args.startsWith("usage ") && options?.usageDelay !== undefined
              ? Effect.sleep(options.usageDelay)
              : Effect.void,
          );
        });
      });
      const result = yield* readFxUsageLimits(settings, {}, options?.gatewayStatus).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      return { result, invoked };
    });

  it.effect("checks gateway status, reads team identity, and probes Token Pass", () =>
    Effect.gen(function* () {
      const { result, invoked } = yield* runRead({
        "status --json": {
          code: 0,
          stdout: JSON.stringify({ kind: "status", auth: "fx login", team: "team-acme" }),
        },
        "usage --period today --json": {
          code: 0,
          stdout: usageJson({
            token_pass: {
              granted: "5",
              remaining: "4.5",
              resets_at: "2026-11-01T00:00:00.000Z",
              window: { limit: "1", used: "0.5", used_percent: 50 },
            },
          }),
        },
      });
      assert.deepEqual(invoked, [
        { args: "status --json", provider: "gateway" },
        { args: "usage --period today --json", provider: "gateway" },
      ]);
      assert.deepEqual(result.auth, { workspaceId: "team-acme" });
      assert.equal(result.usageLimits.credentialFingerprint, "team:team-acme");
      assert.equal(result.usageLimits.windows.length, 2);
    }),
  );

  it.effect("skips `fx usage` when gateway is signed out and reuses pre-probed status", () =>
    Effect.gen(function* () {
      const signedOut = yield* runRead({
        "status --json": {
          code: 0,
          stdout: JSON.stringify({ kind: "status", auth: "missing" }),
        },
      });
      assert.deepEqual(signedOut.invoked, [{ args: "status --json", provider: "gateway" }]);
      assert.equal(signedOut.result.usageLimits.unavailable?.reason, "unsupported");
      assert.deepEqual(signedOut.result.auth, { workspaceId: null });

      const transientFailure = yield* runRead({
        "status --json": { code: 1, stdout: "" },
        "usage --period today --json": { code: 1, stdout: "" },
      });
      assert.equal(transientFailure.result.usageLimits.unavailable?.reason, "probeFailed");
      assert.isUndefined(transientFailure.result.auth);

      const reused = yield* runRead(
        {
          "usage --period today --json": {
            code: 0,
            stdout: usageJson({
              token_pass: { granted: "5", remaining: "5", window: null },
            }),
          },
        },
        { gatewayStatus: { signedIn: true, team: "team-cached" } },
      );
      assert.deepEqual(reused.invoked, [
        { args: "usage --period today --json", provider: "gateway" },
      ]);
      assert.equal(reused.result.usageLimits.credentialFingerprint, "team:team-cached");
    }),
  );

  it.effect("returns probeFailed when `fx usage` times out", () =>
    Effect.gen(function* () {
      const usageSpawned = yield* Deferred.make<void>();
      const fiber = yield* runRead(
        {},
        {
          gatewayStatus: { signedIn: true, team: "team-slow" },
          usageDelay: "Infinity",
          usageSpawned,
        },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(usageSpawned);
      yield* TestClock.adjust("10 seconds");
      const { result } = yield* Fiber.join(fiber);
      assert.equal(result.usageLimits.unavailable?.reason, "probeFailed");
    }),
  );
});
