import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravitySupportsQuota } from "./AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_QUOTA_METHOD,
  parseAntigravityQuotaResponse,
  readAntigravityQuota,
} from "./AntigravityQuota.ts";

const checkedAt = "2026-11-28T20:00:00.000Z";

describe("Antigravity ACP quota", () => {
  it("recognizes only explicit boolean quota capability metadata", () => {
    const init = (antigravity: unknown): EffectAcpSchema.InitializeResponse => ({
      protocolVersion: 1,
      agentCapabilities:
        antigravity === undefined ? {} : { _meta: { antigravity: antigravity as never } },
    });
    expect(antigravitySupportsQuota(init(undefined))).toBe(false);
    expect(antigravitySupportsQuota(init({ tier: true }))).toBe(false);
    expect(antigravitySupportsQuota(init({ quota: "true" }))).toBe(false);
    expect(antigravitySupportsQuota(init({ quota: true }))).toBe(true);
  });

  it.effect(
    "maps session, weekly, daily, and enterprise quota buckets and omits untouched or sentinel resets",
    () =>
      Effect.gen(function* () {
        const limits = yield* parseAntigravityQuotaResponse(
          {
            supported: true,
            checkedAt: "2026-11-28T20:00:00Z",
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  {
                    bucketId: "gemini-weekly",
                    displayName: "Weekly Limit",
                    description: "Refreshes weekly.",
                    window: "weekly",
                    remainingFraction: 0.8,
                    resetTime: "2026-12-03T08:22:00Z",
                  },
                  {
                    bucketId: "gemini-5h",
                    displayName: "Five Hour Limit",
                    window: "5h",
                    remainingFraction: 1,
                    // Untouched full-window rolling reset is omitted until usage begins.
                    resetTime: "2026-11-29T01:00:20Z",
                  },
                  {
                    bucketId: "gemini-disabled",
                    displayName: "Disabled Limit",
                    window: "5h",
                    remainingFraction: 0.5,
                    disabled: true,
                  },
                ],
              },
              {
                displayName: "Claude and GPT models",
                buckets: [
                  {
                    bucketId: "3p-5h",
                    displayName: "Five Hour Limit",
                    window: "5h",
                    remainingFraction: 0,
                    resetTime: "2026-11-28T23:15:00Z",
                  },
                  {
                    bucketId: "3p-weekly",
                    displayName: "Weekly Limit",
                    window: "weekly",
                    remainingFraction: 1,
                    resetTime: "1970-01-01T00:00:00Z",
                  },
                  {
                    bucketId: "counted-only",
                    displayName: "Counted",
                    remainingAmount: 50,
                  },
                ],
              },
              {
                displayName: "Gemini Enterprise Quota",
                buckets: [
                  {
                    bucketId: "gemini-enterprise-weekly",
                    displayName: "Weekly",
                    window: "weekly",
                    remainingFraction: 0.64,
                    resetTime: "2026-12-05T00:00:00Z",
                  },
                  {
                    bucketId: "gemini-daily",
                    displayName: "Daily Limit",
                    window: "daily",
                    remainingFraction: 0.0000001,
                  },
                ],
              },
            ],
          },
          "2026-11-28T21:00:00.000Z",
        );

        expect(limits.checkedAt).toBe(checkedAt);
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows.slice(0, 5)).toEqual([
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude & GPT (shared) · 5-hour",
            usedPercent: 100,
            resetsAt: "2026-11-28T23:15:00.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT (shared) · Weekly",
            usedPercent: 0,
            windowDurationMins: 10_080,
          },
          {
            id: "gemini-enterprise-weekly",
            kind: "weekly",
            label: "Gemini Enterprise Quota · Weekly",
            usedPercent: 36,
            resetsAt: "2026-12-05T00:00:00.000Z",
            windowDurationMins: 10_080,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 20,
            resetsAt: "2026-12-03T08:22:00.000Z",
            windowDurationMins: 10_080,
          },
        ]);
        const nearCap = limits.windows[5];
        expect(nearCap).toMatchObject({
          id: "gemini-daily",
          kind: "other",
          label: "Gemini · Daily",
          windowDurationMins: 1_440,
        });
        expect(nearCap?.usedPercent).toBeLessThan(100);
      }),
  );

  it.effect("reports unsupported auth methods without treating empty summaries as failures", () =>
    Effect.gen(function* () {
      const unsupported = yield* parseAntigravityQuotaResponse(
        { supported: false, checkedAt: "2026-11-28T20:00:00Z", groups: [] },
        checkedAt,
      );
      expect(unsupported).toEqual({
        checkedAt,
        windows: [],
        unavailable: { reason: "unsupported" },
      });

      const empty = yield* parseAntigravityQuotaResponse(
        { supported: true, groups: [] },
        checkedAt,
      );
      expect(empty).toEqual({ checkedAt, windows: [] });
    }),
  );

  it.effect(
    "classifies ACP quota responses across refresh, auth_required, method_not_found, closed, and timeout",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ readonly method: string; readonly payload: unknown }> = [];
        const ok = yield* readAntigravityQuota(
          {
            request: (method, payload) => {
              calls.push({ method, payload });
              return Effect.succeed({ supported: false, checkedAt, groups: [] });
            },
          },
          { refresh: true },
        );
        expect(calls).toEqual([{ method: ANTIGRAVITY_QUOTA_METHOD, payload: { refresh: true } }]);
        expect(ok).toEqual({
          _tag: "limits",
          limits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
        });

        const signInRequired = yield* readAntigravityQuota({
          request: () =>
            Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32000,
                errorMessage: "Authentication required",
              }),
            ),
        });
        expect(signInRequired).toEqual({ _tag: "unauthenticated" });

        const missingMethod = yield* readAntigravityQuota({
          request: () =>
            Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound(ANTIGRAVITY_QUOTA_METHOD)),
        });
        expect(missingMethod).toEqual({ _tag: "unadvertised" });

        const closed = yield* readAntigravityQuota(
          {
            request: () =>
              Effect.fail(
                new EffectAcpErrors.AcpTransportError({ detail: "closed", cause: undefined }),
              ),
          },
          { ignoreClosed: true },
        );
        expect(closed).toEqual({ _tag: "closed" });

        const malformed = yield* readAntigravityQuota({
          request: () => Effect.succeed({ unexpected: true }),
        });
        expect(malformed._tag).toBe("limits");
        if (malformed._tag === "limits") {
          expect(malformed.limits.unavailable?.reason).toBe("probeFailed");
        }

        const timedOutFiber = yield* readAntigravityQuota({
          request: () => Effect.never,
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust("31 seconds");
        const timedOut = yield* Fiber.join(timedOutFiber);
        expect(timedOut._tag).toBe("limits");
        if (timedOut._tag === "limits") {
          expect(timedOut.limits.unavailable?.reason).toBe("probeFailed");
        }
      }),
  );
});
