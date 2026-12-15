import {
  DEFAULT_SERVER_SETTINGS,
  UsageDay,
  type UsagePricing,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Server } = Story;

describe("Spec: Server Usage Summary", () => {
  it.effect(
    "handles usage summary ifRevision dedup, price-override RPC interruption, failed awaitRefresh fallback, daily persistence across restart, hourly opt-out, and forced refresh",
    () => {
      const host = Server.host("env-usage-lifecycle", {
        label: "Usage Host",
        httpBaseUrl: "https://usage.example.test",
      });
      const usageInput = Server.usageInput();
      const pricing: UsagePricing = {
        status: "fresh",
        source: "litellm",
        fetchedAt: "2026-08-01T09:00:00.000Z",
        knownModels: 1,
      };
      const revInput: UsageSummaryInput = {
        timeZone: "UTC",
        sinceDay: UsageDay.make("2026-08-01"),
        untilDay: UsageDay.make("2026-08-01"),
      };
      const baseSource = Server.cursorSource(false);
      const baseSummary = Server.usageSummary(revInput, 0.01, {
        readAt: "2026-08-01T10:00:00.000Z",
        sources: [Server.cursorSource(true)],
        pricing,
        scanDurationMs: 12,
        revision: "rev-1",
      });
      const baseBucket = baseSummary.buckets[0]!;

      return Story.make({ name: "usage-summary-full-lifecycle", hosts: [host] })(
        // Session 1: connect and install usage rates RPC.
        Server.connect(host),
        Server.enableRefreshUsageRates(host, pricing),

        // 1. ifRevision + notModified hydration across provisional, plain, awaitRefresh, warm, and forced reads.
        Server.configureUsageSummary(host, {
          kind: "scripted",
          respond: (input, requestIndex) => {
            if (input.provisional === true) return baseSummary;
            if (input.awaitRefresh === true) {
              return {
                ...baseSummary,
                readAt: "2026-08-01T10:00:02.000Z",
                buckets: [],
                sources: [baseSource],
                notModified: true,
              };
            }
            if (requestIndex === 2) {
              return {
                ...baseSummary,
                readAt: "2026-08-01T10:00:01.000Z",
                buckets: [],
                notModified: true,
              };
            }
            if (requestIndex === 4) {
              return {
                ...baseSummary,
                readAt: "2026-08-01T10:05:00.000Z",
                buckets: [{ ...baseBucket, records: 2 }],
                sources: [baseSource],
                revision: "rev-2",
              };
            }
            return {
              ...baseSummary,
              readAt: "2026-08-01T10:06:00.000Z",
              buckets: [],
              sources: [baseSource],
              revision: "rev-2",
              notModified: true,
            };
          },
        }),
        Server.mountUsageSummary(host, revInput),
        Server.expectUsageSummary(
          host,
          "hydrates provisional -> notModified -> awaitRefresh cleanly",
          (settled, { requests }) => {
            expect(requests).toEqual([
              { ...revInput, provisional: true },
              { ...revInput, maxStaleMs: 60_000, ifRevision: "rev-1" },
              { ...revInput, awaitRefresh: true, maxStaleMs: 60_000, ifRevision: "rev-1" },
            ]);
            expect(settled.revision).toBe("rev-1");
            expect(settled.notModified).toBeUndefined();
            expect(settled.buckets).toEqual([baseBucket]);
            expect(settled.sources[0]?.refreshing).toBeUndefined();
          },
        ),

        Server.refreshUsageSummary(host),
        Server.expectUsageSummary(
          host,
          "warm refresh advances revision to rev-2",
          (refreshed, { requests }) => {
            expect(requests[3]).toEqual({
              ...revInput,
              maxStaleMs: 60_000,
              ifRevision: "rev-1",
            });
            expect(refreshed.revision).toBe("rev-2");
            expect(refreshed.buckets).toEqual([{ ...baseBucket, records: 2 }]);
          },
          { awaitMinRequests: 4 },
        ),

        Server.refreshUsageRates(host),
        Server.refreshUsageSummary(host),
        Server.expectUsageSummary(
          host,
          "forced refresh omits maxStaleMs and hydrates notModified rev-2",
          (forced, { requests }) => {
            expect(requests[4]).toEqual({ ...revInput, ifRevision: "rev-2" });
            expect(forced.revision).toBe("rev-2");
            expect(forced.notModified).toBeUndefined();
            expect(forced.buckets).toEqual([{ ...baseBucket, records: 2 }]);
          },
          { awaitMinRequests: 5 },
        ),
        Server.unmountUsageSummary(host),

        // 2. Price-override settingsUpdated interrupts pending usage RPC over the wire.
        Server.configureUsageSummary(host, { kind: "interruptFirst" }),
        Server.mountUsageSummary(host, { ...usageInput, untilDay: UsageDay.make("2026-09-02") }),
        Server.awaitUsageRequestStarted(host),
        Server.pushSettings(host, {
          ...DEFAULT_SERVER_SETTINGS,
          usagePriceOverrides: {
            "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
          },
        }),
        Server.expectUsageSummary(
          host,
          "re-reads with updated price override",
          (summary) => {
            expect(summary.buckets[0]?.costUsd).toBe(5);
          },
          { awaitPredicate: (v) => v.buckets[0]?.costUsd === 5 },
        ),
        Server.awaitUsageInterrupted(host, { expectedRequests: 2 }),
        Server.unmountUsageSummary(host),

        // 3. Failed awaitRefresh (UsageReadError) preserves cached summary and skips provisional on price refresh.
        Server.configureUsageSummary(host, { kind: "failAwaitRefresh" }),
        Server.mountUsageSummary(host, { ...usageInput, untilDay: UsageDay.make("2026-09-03") }),
        Server.expectUsageSummary(
          host,
          "preserves prior summary after awaitRefresh UsageReadError",
          (summary, { requests, isSuccess }) => {
            expect(summary.sources).toEqual([Server.cursorSource(true)]);
            expect(isSuccess).toBe(true);
            expect(
              requests.map(({ provisional, awaitRefresh }) => ({ provisional, awaitRefresh })),
            ).toEqual([
              { provisional: true, awaitRefresh: undefined },
              { provisional: undefined, awaitRefresh: undefined },
              { provisional: undefined, awaitRefresh: true },
            ]);
          },
        ),
        Server.pushSettings(host, {
          ...DEFAULT_SERVER_SETTINGS,
          usagePriceOverrides: {
            "custom-model": { inputCostPerMillionTokens: 8, outputCostPerMillionTokens: 16 },
          },
        }),
        Server.expectUsageSummary(
          host,
          "skips provisional on subsequent price-override refresh",
          (_summary, { requests }) => {
            expect(requests[3]?.provisional).toBeUndefined();
          },
          { awaitPredicate: (v) => v.buckets[0]?.costUsd === 8 },
        ),
        Server.unmountUsageSummary(host),

        // 4a. Persist settled daily summary for usageInput before restarting client.
        Server.rememberUsageCounters(host),
        Server.configureUsageSummary(host, { kind: "staticPrice", price: 0 }),
        Server.mountUsageSummary(host, usageInput),
        Server.expectUsageSummary(
          host,
          "persists daily summary to queryCache",
          (_summary, { queryCacheDelta }) => {
            expect(queryCacheDelta).toBe(1);
          },
          { yieldAfter: true },
        ),
        Server.unmountUsageSummary(host),

        // Session 2: restart against persisted storage, hydrate daily cache, skip provisional, verify hourly opt-out & forced refresh.
        Server.restart(host),
        Server.configureUsageSummary(host, { kind: "gatedFirst" }),
        Server.bootAtoms(),
        Server.awaitLiveConfig(host),

        Server.mountUsageSummary(host, usageInput),
        Server.expectUsageSummary(
          host,
          "hydrates persisted daily summary immediately from cache",
          (cached) => {
            expect(cached.sinceDay).toBe(usageInput.sinceDay);
          },
          { awaitCached: true },
        ),
        Server.awaitUsageRequestStarted(host),
        Server.expectUsageRequests(
          host,
          "skips provisional read on warm persisted cache",
          (reqs) => {
            expect(
              reqs.map(({ provisional, maxStaleMs }) => ({ provisional, maxStaleMs })),
            ).toEqual([{ provisional: undefined, maxStaleMs: 60_000 }]);
          },
        ),
        Server.releaseUsageRequest(host),
        Server.expectUsageSummary(host, "live refresh settles", () => {}),
        Server.unmountUsageSummary(host),

        // Hourly windows are not persisted to EnvironmentQueryStore.
        Server.rememberUsageCounters(host),
        Server.mountUsageSummary(host, {
          ...usageInput,
          resolution: "hour",
          sinceTime: "2026-09-03T12:00:00.000Z",
          untilTime: "2026-09-04T12:00:00.000Z",
        }),
        Server.expectUsageSummary(
          host,
          "hourly window does not write to queryCache",
          (_summary, { queryCacheDelta }) => {
            expect(queryCacheDelta).toBe(0);
          },
          { yieldAfter: true },
        ),
        Server.unmountUsageSummary(host),

        // Forced refresh clears maxStaleMs on both the initial read and awaitRefresh follow-up.
        Server.setUsageRefreshingSource(host, true),
        Server.mountUsageSummary(host, { ...usageInput, maxStaleMs: 30_000 }),
        Server.expectUsageSummary(host, "initial refreshing summary settles", () => {}),
        Server.rememberUsageCounters(host),
        Server.refreshUsageRates(host),
        Server.refreshUsageSummary(host),
        Server.expectUsageSummary(
          host,
          "forced refresh clears maxStaleMs on both read and awaitRefresh",
          (_summary, { newRequests }) => {
            expect(
              newRequests.map(({ awaitRefresh, maxStaleMs }) => ({ awaitRefresh, maxStaleMs })),
            ).toEqual([
              { awaitRefresh: undefined, maxStaleMs: undefined },
              { awaitRefresh: true, maxStaleMs: undefined },
            ]);
          },
          { awaitAdditionalRequests: 2 },
        ),
        Server.unmountUsageSummary(host),
      );
    },
  );
});
