import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { FxSettings } from "../settings.ts";
import {
  combineFxUsageResults,
  parseFxCreditsOutput,
  parseFxUsageOutput,
  readFxUsageLimits,
} from "./usageLimits.ts";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(FxSettings)({ enabled: true });
const NOW_MS = Date.parse("2026-11-30T15:00:00.000Z");
const CHECKED_AT = "2026-11-30T15:00:00.000Z";

function processHandle(stdout: string, code = 0, stderr = "") {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_201),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stdout)),
    stderr: stderr.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("parseFxUsageOutput", () => {
  it("maps AI Gateway daily, weekly, monthly, none, and $0 budgets", () => {
    const monthly = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        schema_version: 2,
        source: "ai_gateway",
        status: "ready",
        budget: { limit: 200, spent: 50, period: "monthly" },
      }),
      stderr: "",
      nowMs: NOW_MS,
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
        budget: { limit: 10, spent: 12, period: "daily" },
      }),
      stderr: "",
      nowMs: NOW_MS,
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
        budget: { limit: 100, spent: 40, period: "weekly" },
      }),
      stderr: "",
      nowMs: NOW_MS,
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

    const zeroCap = parseFxUsageOutput({
      backend: "gateway",
      code: 0,
      stdout: JSON.stringify({
        kind: "usage",
        status: "ready",
        budget: { limit: 0, spent: 0, period: "monthly" },
      }),
      stderr: "",
      nowMs: NOW_MS,
    });
    assert.deepEqual(zeroCap.windows, []);
    assert.isTrue(zeroCap.zeroSpendCap);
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
          ],
        },
      }),
      stderr: "",
      nowMs: NOW_MS,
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
    ]);
  });

  it("maps Grok allowance and external usage link", () => {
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
      stderr: "",
      nowMs: NOW_MS,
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
  });

  it("treats unknown command and unavailable cleanly, and failed/invalid JSON as probeFailed", () => {
    assert.isUndefined(
      parseFxUsageOutput({
        backend: "gateway",
        code: 2,
        stdout: "",
        stderr: "unknown command: usage",
        nowMs: NOW_MS,
      }).probeFailed,
    );
    assert.isUndefined(
      parseFxUsageOutput({
        backend: "gateway",
        code: 1,
        stdout: JSON.stringify({ kind: "usage", status: "unavailable", reason: "no_team" }),
        stderr: "",
        nowMs: NOW_MS,
      }).probeFailed,
    );
    assert.isTrue(
      parseFxUsageOutput({
        backend: "gateway",
        code: 1,
        stdout: JSON.stringify({ kind: "usage", status: "failed", reason: "network" }),
        stderr: "",
        nowMs: NOW_MS,
      }).probeFailed,
    );
    assert.isTrue(
      parseFxUsageOutput({
        backend: "gateway",
        code: 0,
        stdout: "not json",
        stderr: "",
        nowMs: NOW_MS,
      }).probeFailed,
    );
  });
});

describe("parseFxCreditsOutput", () => {
  it("maps Token Pass remaining credit, clamps overdrawn and >$150, and handles absent/null/malformed", () => {
    const partial = parseFxCreditsOutput({
      code: 0,
      stdout: JSON.stringify({
        kind: "credits",
        token_pass: { remaining: "75", resets_at: "2026-12-03T08:00:00Z" },
      }),
    });
    assert.deepEqual(partial.windows, [
      {
        id: "gateway_token_pass",
        kind: "monthly",
        label: "Token Pass",
        usedPercent: 50,
        resetsAt: "2026-12-03T08:00:00.000Z",
      },
    ]);

    const overdrawn = parseFxCreditsOutput({
      code: 0,
      stdout: JSON.stringify({
        kind: "credits",
        token_pass: { remaining: "-5.5", resets_at: null },
      }),
    });
    assert.equal(overdrawn.windows[0]?.usedPercent, 100);

    const bonus = parseFxCreditsOutput({
      code: 0,
      stdout: JSON.stringify({
        kind: "credits",
        token_pass: { remaining: 200 },
      }),
    });
    assert.equal(bonus.windows[0]?.usedPercent, 0);

    const noPass = parseFxCreditsOutput({
      code: 0,
      stdout: JSON.stringify({ kind: "credits", token_pass: null }),
    });
    assert.deepEqual(noPass.windows, []);
    assert.isUndefined(noPass.probeFailed);

    const nullRemaining = parseFxCreditsOutput({
      code: 0,
      stdout: JSON.stringify({ kind: "credits", token_pass: { remaining: null } }),
    });
    assert.isTrue(nullRemaining.probeFailed);

    const errorReply = parseFxCreditsOutput({
      code: 0,
      stdout: JSON.stringify({ kind: "credits", error: "Unauthorized" }),
    });
    assert.isTrue(errorReply.probeFailed);
  });
});

describe("combineFxUsageResults", () => {
  it("pools gateway-only limits by team fingerprint and omits team fingerprint when mixed with Codex", () => {
    const gatewayOnly = combineFxUsageResults({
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
    assert.equal(gatewayOnly?.credentialFingerprint, "vercel-team:acme-team");
    assert.equal(gatewayOnly?.windows.length, 1);

    const mixed = combineFxUsageResults({
      checkedAt: CHECKED_AT,
      signedInBackends: ["gateway", "codex"],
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
        {
          backend: "codex",
          windows: [
            {
              id: "codex_codex_primary",
              kind: "session",
              label: "Codex · Session",
              usedPercent: 10,
            },
          ],
        },
      ],
    });
    assert.isUndefined(mixed?.credentialFingerprint);
    assert.equal(mixed?.windows.length, 2);
  });

  it("returns undefined when signed out, probeFailed when a probe fails with no windows, and unsupported otherwise", () => {
    assert.isUndefined(
      combineFxUsageResults({
        checkedAt: CHECKED_AT,
        signedInBackends: [],
        unknownStatusBackends: [],
        results: [],
      }),
    );
    assert.equal(
      combineFxUsageResults({
        checkedAt: CHECKED_AT,
        signedInBackends: ["gateway"],
        unknownStatusBackends: [],
        results: [{ backend: "gateway", windows: [], probeFailed: true }],
      })?.unavailable?.reason,
      "probeFailed",
    );
    assert.equal(
      combineFxUsageResults({
        checkedAt: CHECKED_AT,
        signedInBackends: ["gateway"],
        unknownStatusBackends: [],
        results: [{ backend: "gateway", windows: [] }],
      })?.unavailable?.reason,
      "unsupported",
    );
  });
});

describe("readFxUsageLimits", () => {
  it.effect("probes signed-in backends concurrently and returns gateway workspaceId", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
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
            budget: { limit: 100, spent: 20, period: "monthly" },
          }),
          "gateway credits --json": JSON.stringify({
            kind: "credits",
            token_pass: { remaining: "120", resets_at: "2026-12-03T08:00:00Z" },
          }),
          "codex status --json": JSON.stringify({ kind: "status", auth: "missing" }),
          "grok status --json": JSON.stringify({ kind: "status", auth: "missing" }),
        };
        const stdout = outputs[key];
        return Effect.succeed(processHandle(stdout ?? "", stdout === undefined ? 1 : 0));
      });

      const result = yield* readFxUsageLimits(settings, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(result.auth, { workspaceId: "acme-team" });
      assert.equal(result.usageLimits?.credentialFingerprint, "vercel-team:acme-team");
      assert.deepEqual(
        result.usageLimits?.windows.map((window) => [window.id, window.usedPercent]),
        [
          ["gateway_budget", 20],
          ["gateway_token_pass", 20],
        ],
      );
      assert.isFalse(seen.some((entry) => entry.startsWith("codex usage")));
      assert.isFalse(seen.some((entry) => entry.startsWith("grok usage")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
