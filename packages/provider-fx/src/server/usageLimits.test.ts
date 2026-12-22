import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { FxSettings } from "../settings.ts";
import { fxUsageOutputToLimits, readFxUsageLimits } from "./usageLimits.ts";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(FxSettings)({ enabled: true });
const checkedAt = "2026-10-15T12:30:00.000Z";

function processHandle(stdout: string, code: number) {
  const exitCode = ChildProcessSpawner.ExitCode(code);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_201),
    exitCode: Effect.succeed(exitCode),
    exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stdout)),
    stderr: Stream.empty,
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
  const signedIn = (team?: string) => ({
    code: 0,
    stdout: JSON.stringify({ kind: "status", auth: "fx login", ...(team ? { team } : {}) }),
  });
  const signedOut = { code: 0, stdout: JSON.stringify({ kind: "status", auth: "missing" }) };
  const unread = { code: 1, stdout: "" };
  const tokenPass = {
    code: 0,
    stdout: usageJson({ token_pass: { granted: "5", remaining: "4", window: null } }),
  };
  const usageSignedOut = {
    code: 1,
    stdout: usageJson({ status: "unavailable", reason: "no_gateway_sign_in" }),
  };

  // Each run lists fx's answers in the order it is asked; `reads` checks nothing else is spawned.
  it.effect.each([
    {
      name: "labels Token Pass with its team",
      answers: [signedIn("team-a"), tokenPass, signedIn("team-a")],
      reads: ["status", "usage", "status"],
      workspaceId: "team-a",
      fingerprint: "team:team-a",
      unavailable: undefined,
    },
    {
      name: "reports an API key's Token Pass without a team",
      answers: [signedIn(), tokenPass, signedIn()],
      reads: ["status", "usage", "status"],
      workspaceId: null,
      fingerprint: undefined,
      unavailable: undefined,
    },
    {
      name: "skips usage when signed out",
      answers: [signedOut],
      reads: ["status"],
      workspaceId: null,
      fingerprint: undefined,
      unavailable: "unsupported",
    },
    {
      name: "keeps the sign-in unknown when fx cannot be read",
      answers: [unread, unread],
      reads: ["status", "usage"],
      workspaceId: undefined,
      fingerprint: undefined,
      unavailable: "probeFailed",
    },
    {
      name: "discards usage read across a team switch",
      answers: [signedIn("team-a"), tokenPass, signedIn("team-b")],
      reads: ["status", "usage", "status"],
      workspaceId: "team-b",
      fingerprint: undefined,
      unavailable: "probeFailed",
    },
    {
      name: "discards an API key's usage after it is removed",
      answers: [signedIn(), tokenPass, signedOut],
      reads: ["status", "usage", "status"],
      workspaceId: null,
      fingerprint: undefined,
      unavailable: "unsupported",
    },
    {
      name: "clears the team when usage reports the sign-out first",
      answers: [signedIn("team-a"), usageSignedOut],
      reads: ["status", "usage"],
      workspaceId: null,
      fingerprint: undefined,
      unavailable: "unsupported",
    },
    {
      name: "keeps the team when only usage fails",
      answers: [signedIn("team-a"), unread],
      reads: ["status", "usage"],
      workspaceId: "team-a",
      fingerprint: undefined,
      unavailable: "probeFailed",
    },
  ])("$name", ({ answers, reads, workspaceId, fingerprint, unavailable }) =>
    Effect.gen(function* () {
      const asked: Array<unknown> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const answer = answers[asked.length];
        asked.push(ChildProcess.isStandardCommand(command) ? command.args[0] : undefined);
        return Effect.succeed(processHandle(answer?.stdout ?? "", answer?.code ?? 2));
      });
      const { usageLimits, auth } = yield* readFxUsageLimits(settings, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(asked, reads);
      assert.strictEqual(auth?.workspaceId, workspaceId);
      assert.strictEqual(usageLimits.credentialFingerprint, fingerprint);
      assert.strictEqual(usageLimits.unavailable?.reason, unavailable);
    }),
  );
});
