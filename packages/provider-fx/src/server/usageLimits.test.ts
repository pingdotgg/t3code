import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { FxSettings } from "../settings.ts";
import { combineFxUsageResults, parseFxUsageOutput, readFxUsageLimits } from "./usageLimits.ts";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(FxSettings)({ enabled: true });
const FETCHED_AT_MS = Date.parse("2026-11-30T15:00:00.000Z");
const CHECKED_AT = "2026-11-30T15:00:00.000Z";

function processHandle(stdout: string, code = 0, answered: Effect.Effect<void> = Effect.void) {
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
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("parseFxUsageOutput", () => {
  it("maps AI Gateway daily, weekly, monthly, none, and $0 budgets using fetched_at_ms", () => {
    const monthly = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        schema_version: 2,
        source: "ai_gateway",
        status: "ready",
        fetched_at_ms: FETCHED_AT_MS,
        budget: { limit: 200, spent: 50, period: "monthly" },
      }),
    });
    assert.deepEqual(monthly.windows, [
      {
        id: "gateway_budget",
        kind: "monthly",
        label: "AI Gateway · Monthly budget",
        usedPercent: 25,
        resetsAt: "2026-12-01T00:00:00.000Z",
      },
    ]);

    const daily = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        status: "ready",
        fetched_at_ms: FETCHED_AT_MS,
        budget: { limit: 10, spent: 12, period: "daily" },
      }),
    });
    assert.deepEqual(daily.windows, [
      {
        id: "gateway_budget",
        kind: "other",
        label: "AI Gateway · Daily budget",
        usedPercent: 100,
        resetsAt: "2026-12-01T00:00:00.000Z",
        windowDurationMins: 1440,
      },
    ]);

    const weekly = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        status: "ready",
        fetched_at_ms: FETCHED_AT_MS,
        budget: { limit: 100, spent: 40, period: "weekly" },
      }),
    });
    assert.deepEqual(weekly.windows, [
      {
        id: "gateway_budget",
        kind: "weekly",
        label: "AI Gateway · Weekly budget",
        usedPercent: 40,
        windowDurationMins: 10_080,
      },
    ]);

    const nonePeriod = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        status: "ready",
        fetched_at_ms: FETCHED_AT_MS,
        budget: { limit: 500, spent: 125, period: "none" },
      }),
    });
    assert.deepEqual(nonePeriod.windows, [
      {
        id: "gateway_budget",
        kind: "other",
        label: "AI Gateway · Budget",
        usedPercent: 25,
      },
    ]);

    const zeroCap = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        status: "ready",
        fetched_at_ms: null,
        budget: { limit: 0, spent: 0, period: "monthly" },
      }),
    });
    assert.deepEqual(zeroCap.windows, [
      {
        id: "gateway_budget",
        kind: "monthly",
        label: "AI Gateway · Monthly budget",
        usedPercent: 100,
      },
    ]);
  });

  it("maps Codex primary and secondary limit windows", () => {
    const result = parseFxUsageOutput({
      backend: "codex",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        source: "chatgpt",
        status: "ready",
        codex: {
          plan: "Pro",
          limits: [
            {
              name: "Codex",
              reached: false,
              primary: {
                used_percent: 32,
                window_seconds: 18_000,
                resets_at_ms: Date.parse("2026-11-30T20:00:00.000Z"),
              },
              secondary: {
                used_percent: 61,
                window_seconds: 604_800,
                resets_at_ms: Date.parse("2026-12-07T00:00:00.000Z"),
              },
            },
            {
              name: "Code Review",
              reached: true,
              primary: {
                used_percent: 100,
                window_seconds: 604_800,
                resets_at_ms: null,
              },
            },
            {
              name: "Cloud Tasks",
              reached: false,
              primary: {
                used_percent: 50,
                window_seconds: 86_400,
                resets_at_ms: null,
              },
            },
          ],
        },
      }),
    });
    assert.deepEqual(result.windows, [
      {
        id: "codex_codex_primary",
        kind: "session",
        label: "Codex · Session",
        usedPercent: 32,
        resetsAt: "2026-11-30T20:00:00.000Z",
        windowDurationMins: 300,
      },
      {
        id: "codex_codex_secondary",
        kind: "weekly",
        label: "Codex · Weekly",
        usedPercent: 61,
        resetsAt: "2026-12-07T00:00:00.000Z",
        windowDurationMins: 10_080,
      },
      {
        id: "codex_code_review_primary",
        kind: "weekly",
        label: "Codex · Code Review · Weekly",
        usedPercent: 100,
        windowDurationMins: 10_080,
      },
      {
        id: "codex_cloud_tasks_primary",
        kind: "other",
        label: "Codex · Cloud Tasks · Daily",
        usedPercent: 50,
        windowDurationMins: 1440,
      },
    ]);
  });

  it("maps Grok allowance, per-product fallback, and external usage link", () => {
    const result = parseFxUsageOutput({
      backend: "grok",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        source: "grok",
        status: "ready",
        grok: {
          used_percent: 45,
          period: "monthly",
          resets_at_ms: Date.parse("2026-12-15T00:00:00.000Z"),
          settings: {
            plan: "SuperGrok Heavy",
            usage_url: "https://grok.com/settings/billing",
          },
        },
      }),
    });
    assert.deepEqual(result.windows, [
      {
        id: "grok_allowance",
        kind: "monthly",
        label: "Grok · Monthly",
        usedPercent: 45,
        resetsAt: "2026-12-15T00:00:00.000Z",
      },
    ]);
    assert.deepEqual(result.externalUsage, {
      label: "SuperGrok Heavy",
      url: "https://grok.com/settings/billing",
    });

    const combined = parseFxUsageOutput({
      backend: "grok",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        source: "grok",
        status: "ready",
        grok: {
          used_percent: 42.5,
          period: "monthly",
          resets_at_ms: Date.parse("2026-12-15T00:00:00.000Z"),
          products: [
            { name: "Grok Build", used_percent: 100 },
            { name: "Chat", used_percent: 25 },
          ],
        },
      }),
    });
    assert.deepEqual(combined.windows, [
      {
        id: "grok_allowance",
        kind: "monthly",
        label: "Grok · Monthly",
        usedPercent: 42.5,
        resetsAt: "2026-12-15T00:00:00.000Z",
      },
      {
        id: "grok_grok_build",
        kind: "other",
        label: "Grok · Grok Build",
        usedPercent: 100,
        resetsAt: "2026-12-15T00:00:00.000Z",
      },
      {
        id: "grok_chat",
        kind: "other",
        label: "Grok · Chat",
        usedPercent: 25,
        resetsAt: "2026-12-15T00:00:00.000Z",
      },
    ]);

    const productOnly = parseFxUsageOutput({
      backend: "grok",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        source: "grok",
        status: "ready",
        grok: {
          used_percent: null,
          period: null,
          products: [{ name: "grok build", used_percent: 70 }],
        },
      }),
    });
    assert.deepEqual(productOnly.windows, [
      {
        id: "grok_grok_build",
        kind: "other",
        label: "Grok · grok build",
        usedPercent: 70,
      },
    ]);
  });

  it("treats CLI usage errors (exit code 1/2) and unavailable cleanly, and failed/invalid JSON as probeFailed", () => {
    assert.isUndefined(
      parseFxUsageOutput({
        backend: "gateway",
        code: 2,
        stdout: "",
      }).probeFailed,
    );
    assert.isUndefined(
      parseFxUsageOutput({
        backend: "gateway",
        code: 1,
        stdout: JSON.stringify({
          kind: "usage",
          error: "invalid arguments",
          code: "InvalidUsageArgs",
        }),
        stderr: "",
      }).probeFailed,
    );
    assert.isUndefined(
      parseFxUsageOutput({
        backend: "gateway",
        code: 1,
        stdout: JSON.stringify({ kind: "usage", status: "unavailable", reason: "no_team" }),
      }).probeFailed,
    );
    assert.isTrue(
      parseFxUsageOutput({
        backend: "gateway",
        code: 1,
        stdout: JSON.stringify({ kind: "usage", status: "failed", reason: "network" }),
      }).probeFailed,
    );
    assert.isTrue(
      parseFxUsageOutput({
        backend: "gateway",
        code: 0,
        stdout: "not json",
      }).probeFailed,
    );
  });
  it("maps Token Pass dynamic grant and 5-hour session window from fx usage, including Hobby not_available reports", () => {
    const hobbyNotAvailable = parseFxUsageOutput({
      backend: "gateway",
      code: 1,
      stdout: JSON.stringify({
        kind: "usage",
        schema_version: 2,
        source: "ai_gateway",
        status: "failed",
        reason: "not_available",
        token_pass: {
          granted: "5",
          remaining: "3.75",
          resets_at: "2027-01-01T00:00:00Z",
          window: {
            limit: "1",
            used: "0.25",
            used_percent: 25,
            started_at: "2026-12-18T12:40:00Z",
            resets_at: "2026-12-18T17:40:00Z",
          },
        },
      }),
    });
    assert.isUndefined(hobbyNotAvailable.probeFailed);
    assert.deepEqual(hobbyNotAvailable.windows, [
      {
        id: "gateway_token_pass_session",
        kind: "session",
        label: "Token Pass · Session",
        usedPercent: 25,
        resetsAt: "2026-12-18T17:40:00.000Z",
        windowDurationMins: 300,
      },
      {
        id: "gateway_token_pass_monthly",
        kind: "monthly",
        label: "Token Pass · Monthly",
        usedPercent: 25,
        resetsAt: "2027-01-01T00:00:00.000Z",
      },
    ]);

    const plusPlan = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        status: "ready",
        token_pass: {
          granted: "20",
          remaining: "20",
          resets_at: "2027-01-01T00:00:00.000Z",
          window: null,
        },
      }),
    });
    assert.deepEqual(plusPlan.windows, [
      {
        id: "gateway_token_pass_monthly",
        kind: "monthly",
        label: "Token Pass · Monthly",
        usedPercent: 0,
        resetsAt: "2027-01-01T00:00:00.000Z",
      },
    ]);

    const usedUpMonthly = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        status: "ready",
        token_pass: {
          granted: "5",
          remaining: "0",
          resets_at: "2027-01-01T00:00:00.000Z",
          window: {
            limit: "1",
            used: "0.5",
            used_percent: 50,
            resets_at: "2026-12-18T17:40:00.000Z",
          },
        },
      }),
    });
    assert.deepEqual(usedUpMonthly.windows, [
      {
        id: "gateway_token_pass_monthly",
        kind: "monthly",
        label: "Token Pass · Monthly",
        usedPercent: 100,
        resetsAt: "2027-01-01T00:00:00.000Z",
      },
    ]);

    const transientFailureWithTokenPass = parseFxUsageOutput({
      backend: "gateway",
      code: 1,
      stdout: JSON.stringify({
        kind: "usage",
        status: "failed",
        reason: "network",
        token_pass: {
          granted: "2.42",
          remaining: "2.42",
          window: { used_percent: 40, resets_at: null },
        },
      }),
    });
    assert.isTrue(transientFailureWithTokenPass.probeFailed);
    assert.deepEqual(transientFailureWithTokenPass.windows, [
      {
        id: "gateway_token_pass_session",
        kind: "session",
        label: "Token Pass · Session",
        usedPercent: 40,
        windowDurationMins: 300,
      },
      {
        id: "gateway_token_pass_monthly",
        kind: "monthly",
        label: "Token Pass · Monthly",
        usedPercent: 0,
      },
    ]);

    const hobbyNoPass = parseFxUsageOutput({
      backend: "gateway",
      code: 1,
      stdout: JSON.stringify({
        kind: "usage",
        status: "failed",
        reason: "not_available",
        token_pass: null,
      }),
    });
    assert.isUndefined(hobbyNoPass.probeFailed);
    assert.deepEqual(hobbyNoPass.windows, []);

    const missingGranted = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        status: "ready",
        token_pass: { remaining: "5", resets_at: "2027-01-01T00:00:00.000Z" },
      }),
    });
    assert.isUndefined(missingGranted.probeFailed);
    assert.deepEqual(missingGranted.windows, []);
  });
});

describe("combineFxUsageResults", () => {
  it("sets team fingerprint only when Token Pass windows are the sole limits, never for per-member Gateway budgets", () => {
    const tokenPassOnly = combineFxUsageResults({
      checkedAt: CHECKED_AT,
      signedInBackends: ["gateway"],
      unknownStatusBackends: [],
      gatewayTeam: "acme-team",
      results: [
        {
          backend: "gateway",
          windows: [
            {
              id: "gateway_token_pass_session",
              kind: "session",
              label: "Token Pass · Session",
              usedPercent: 25,
            },
            {
              id: "gateway_token_pass_monthly",
              kind: "monthly",
              label: "Token Pass · Monthly",
              usedPercent: 30,
            },
          ],
        },
      ],
    });
    assert.equal(tokenPassOnly.usageLimits.credentialFingerprint, "vercel-team:acme-team");

    const memberBudget = combineFxUsageResults({
      checkedAt: CHECKED_AT,
      signedInBackends: ["gateway"],
      unknownStatusBackends: [],
      gatewayTeam: "acme-team",
      results: [
        {
          backend: "gateway",
          windows: [
            {
              id: "gateway_budget",
              kind: "monthly",
              label: "AI Gateway · Monthly budget",
              usedPercent: 30,
            },
          ],
        },
      ],
    });
    assert.isUndefined(memberBudget.usageLimits.credentialFingerprint);
  });

  it("keeps healthy windows visible on partial failures with retry flag and returns unsupported when signed out", () => {
    const partialFailure = combineFxUsageResults({
      checkedAt: CHECKED_AT,
      signedInBackends: ["gateway", "codex"],
      unknownStatusBackends: [],
      results: [
        {
          backend: "gateway",
          windows: [
            {
              id: "gateway_budget",
              kind: "monthly",
              label: "AI Gateway · Monthly budget",
              usedPercent: 20,
            },
          ],
        },
        { backend: "codex", windows: [], probeFailed: true },
      ],
    });
    assert.isUndefined(partialFailure.usageLimits.unavailable);
    assert.equal(partialFailure.usageLimits.windows.length, 1);
    assert.isTrue(partialFailure.hadPartialFailure);

    const allFailed = combineFxUsageResults({
      checkedAt: CHECKED_AT,
      signedInBackends: ["gateway"],
      unknownStatusBackends: [],
      results: [{ backend: "gateway", windows: [], probeFailed: true }],
    });
    assert.equal(allFailed.usageLimits.unavailable?.reason, "probeFailed");
    assert.deepEqual(allFailed.usageLimits.windows, []);

    const signedOut = combineFxUsageResults({
      checkedAt: CHECKED_AT,
      signedInBackends: [],
      unknownStatusBackends: [],
      results: [],
    });
    assert.deepEqual(signedOut.usageLimits.windows, []);
    assert.equal(signedOut.usageLimits.unavailable?.reason, "unsupported");
  });
});

describe("readFxUsageLimits", () => {
  it.effect("probes signed-in backends concurrently and returns gateway workspaceId", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const gatewayStarted = yield* Deferred.make<void>();
      const codexStarted = yield* Deferred.make<void>();
      const releaseBoth = yield* Deferred.make<void>();

      const spawner = ChildProcessSpawner.make((command) => {
        const standard = ChildProcess.isStandardCommand(command) ? command : undefined;
        const args = (standard?.args ?? []).join(" ");
        const backendValue = standard?.options.env?.FX_PROVIDER;
        const backend =
          typeof backendValue === "string" || backendValue === undefined
            ? (backendValue ?? "")
            : Redacted.value(backendValue);
        const key = `${backend} ${args}`;
        seen.push(key);
        const outputs: Record<string, string> = {
          "gateway status --json": JSON.stringify({
            kind: "status",
            auth: "fx login",
            team: "acme-team",
          }),
          "gateway usage --period today --json": JSON.stringify({
            kind: "usage",
            status: "ready",
            fetched_at_ms: FETCHED_AT_MS,
            budget: { limit: 100, spent: 20, period: "monthly" },
            token_pass: {
              granted: "20",
              remaining: "15",
              resets_at: "2026-12-03T08:00:00Z",
              window: {
                limit: "1",
                used: "0.4",
                used_percent: 40,
                started_at: "2026-11-30T10:00:00Z",
                resets_at: "2026-11-30T15:00:00Z",
              },
            },
          }),
          "codex status --json": JSON.stringify({
            kind: "status",
            auth: "chatgpt subscription",
          }),
          "codex usage --period today --json": JSON.stringify({
            kind: "usage",
            status: "ready",
            codex: {
              plan: "Pro",
              limits: [
                {
                  name: "Codex",
                  primary: { used_percent: 15, window_seconds: 18_000, resets_at_ms: null },
                },
              ],
            },
          }),
          "grok status --json": JSON.stringify({ kind: "status", auth: "missing" }),
        };
        const stdout = outputs[key];
        return Effect.gen(function* () {
          if (key === "gateway usage --period today --json") {
            yield* Deferred.succeed(gatewayStarted, undefined);
            return processHandle(stdout ?? "", 0, Deferred.await(releaseBoth));
          }
          if (key === "codex usage --period today --json") {
            yield* Deferred.succeed(codexStarted, undefined);
            return processHandle(stdout ?? "", 0, Deferred.await(releaseBoth));
          }
          return processHandle(stdout ?? "", stdout === undefined ? 1 : 0);
        });
      });

      const fiber = yield* readFxUsageLimits(settings, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );
      // Both backends must start before either finishes.
      yield* Deferred.await(gatewayStarted);
      yield* Deferred.await(codexStarted);
      yield* Deferred.succeed(releaseBoth, undefined);

      const result = yield* Fiber.join(fiber);
      assert.deepEqual(result.auth, { workspaceId: "acme-team" });
      assert.isUndefined(result.usageLimits?.credentialFingerprint);
      assert.deepEqual(
        result.usageLimits?.windows.map((window) => [window.id, window.usedPercent]),
        [
          ["codex_codex_primary", 15],
          ["gateway_token_pass_session", 40],
          ["gateway_budget", 20],
          ["gateway_token_pass_monthly", 25],
        ],
      );
      assert.isFalse(seen.some((entry) => entry.startsWith("grok usage")));
      assert.isFalse(seen.some((entry) => entry.includes("credits")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
